import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AssistProviderENUM, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import type { PostAdminUsageDTO } from '../../token-svc/dto/index.js';
import { buildLlmProvider, apiKeyCredential } from '../../assist/llm/provider.factory.js';
import type { LlmCompleteResult, LlmUsage } from '../../assist/llm/types.js';
import type { ResolvedAssistConfig } from '../../assist-config/services/assist-config.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { ComponentAIMetadataService } from '../../component-ai-metadata/services/component-ai-metadata.service.js';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { buildDiagnosisContext, type DiagnosisComponentNote, type DiagnosisContext } from './diagnosisContext.util.js';
import { buildDiagnosisMessages } from './diagnosisPrompt.js';

/**
 * Terminal reasons stamped on `FlowDiagnosis.failReason`. Closed vocabulary the
 * REST surface (task 5) + web (task 7) render against.
 *   - LLM_ERROR         — the single LLM attempt threw (non-timeout), OR Assist
 *                         could not be resolved at job time (backstop; eligibility
 *                         already gated on it).
 *   - LLM_TIMEOUT       — the 120s AbortController fired.
 *   - CONTEXT_ERROR     — context assembly/redaction failed; NOTHING was sent to
 *                         the LLM (D7 fail-closed).
 *   - USAGE_POST_FAILED — the diagnosis COMPLETED but the token-svc usage post
 *                         failed; status stays COMPLETED, this is an advisory flag.
 *   - ORPHANED          — the boot sweep force-failed a stuck PENDING/RUNNING row
 *                         (see diagnosisSweep.service).
 */
export type DiagnosisFailReason = 'LLM_ERROR' | 'LLM_TIMEOUT' | 'CONTEXT_ERROR' | 'USAGE_POST_FAILED' | 'ORPHANED';

/**
 * Hard ceiling on a single diagnosis LLM call. Exported because the eligibility
 * service derives the TTL of its concurrency slot from it — a slot that lapses
 * while its holder is still mid-call would silently defeat the bound.
 */
export const DIAGNOSIS_TIMEOUT_MS = 120_000;

/**
 * AUTODIAG task 4 — the diagnosis job. The eligibility consumer fire-and-forgets
 * `run(created)` on a freshly-inserted PENDING row. This:
 *   1. CAS-transitions PENDING → RUNNING (a 0-row update means another instance or
 *      the boot sweep already owns the row — bail).
 *   2. Assembles the org-scoped, secret-sanitized context (fail-closed).
 *   3. Makes a SINGLE, never-retried LLM call under a 120s abort (retrying an LLM
 *      call that may already have billed risks a billing loop).
 *   4. Persists COMPLETED + meters the spend via token-svc, then emits
 *      `diagnosis.completed`. Any failure lands FAILED + `diagnosis.failed`; the
 *      method NEVER throws (it is dispatched detached).
 */
@Injectable()
export class DiagnosisJobService {
  private readonly log = new Logger(DiagnosisJobService.name);

  constructor(
    @InjectRepository(FlowDiagnosis) private readonly diagWrite: Repository<FlowDiagnosis>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
    private readonly vertexResults: FlowRunVertexResultService,
    private readonly assistConfig: AssistConfigService,
    private readonly componentAiMetadata: ComponentAIMetadataService,
    private readonly cost: CostCalculatorService,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly events: KFEventEmitterV2,
  ) {}

  async run(diagnosis: FlowDiagnosis): Promise<void> {
    const { diagnosisId, organizationId, flowId, flowRunId } = diagnosis;

    // 1. CAS PENDING → RUNNING. The WHERE status='PENDING' is load-bearing: exactly
    //    one worker (or the sweep) may claim the row. 0 rows ⇒ we lost — bail silently.
    const cas = await this.diagWrite.update({ diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.PENDING }, { status: FlowDiagnosisStatusENUM.RUNNING });
    if (!cas.affected) {
      this.log.debug(`diagnosis ${diagnosisId}: PENDING→RUNNING CAS affected 0 rows — another worker/sweep owns it; skipping`);
      return;
    }

    // 2. Assemble context. D7 fail-closed: ANY assembly/redaction error ⇒ FAILED
    //    CONTEXT_ERROR with nothing sent to the LLM.
    let context: DiagnosisContext;
    try {
      context = await this.assembleContext(diagnosis);
    } catch (err) {
      this.log.error(`diagnosis ${diagnosisId}: context assembly failed (fail-closed → CONTEXT_ERROR)`, err instanceof Error ? err.stack : String(err));
      await this.markFailed(diagnosis, 'CONTEXT_ERROR');
      return;
    }

    // 3. Assist must resolve OK. Eligibility gate 8 already checked this; a non-OK
    //    resolve here is a rare TOCTOU / manual-path backstop → LLM_ERROR (we cannot
    //    obtain an LLM to run the diagnosis). resolveForOrg does DB reads + a Vault
    //    secret fetch and can THROW on transient infra errors — wrap it (as the
    //    canonical assist-config-pro-service-llm.provider template does) so a throw
    //    lands FAILED/LLM_ERROR + diagnosis.failed rather than rejecting into the
    //    consumer's .catch and stranding the row RUNNING (the sweep is boot-only).
    let resolved: ResolvedAssistConfig;
    try {
      resolved = await this.assistConfig.resolveForOrg(organizationId);
    } catch (err) {
      this.log.warn(`diagnosis ${diagnosisId}: Assist config resolution threw (transient infra?) → LLM_ERROR: ${err instanceof Error ? err.message : String(err)}`);
      await this.markFailed(diagnosis, 'LLM_ERROR');
      return;
    }
    if (resolved.status !== 'OK') {
      this.log.warn(`diagnosis ${diagnosisId}: Assist not configured at job time (status=${resolved.status}) → LLM_ERROR`);
      await this.markFailed(diagnosis, 'LLM_ERROR');
      return;
    }

    // 4. SINGLE LLM attempt under a 120s abort. NEVER retried — a retry after a call
    //    that may already have reached the provider risks double-billing.
    const cacheable = resolved.provider !== AssistProviderENUM.OLLAMA;
    const request = { modelId: resolved.modelId, ...buildDiagnosisMessages(context, cacheable) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIAGNOSIS_TIMEOUT_MS);
    let result: LlmCompleteResult;
    try {
      const provider = await buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) });
      result = await provider.complete(request, controller.signal);
    } catch (err) {
      const reason: DiagnosisFailReason = controller.signal.aborted ? 'LLM_TIMEOUT' : 'LLM_ERROR';
      this.log.warn(`diagnosis ${diagnosisId}: LLM call failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
      await this.markFailed(diagnosis, reason);
      return;
    } finally {
      clearTimeout(timer);
    }

    // 5. Persist COMPLETED. Guard status='RUNNING' so a concurrent sweep can't be
    //    clobbered (and vice-versa). summary = first non-empty markdown-stripped line.
    const markdown = result.text ?? '';
    const done = await this.diagWrite.update(
      { diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.RUNNING },
      {
        status: FlowDiagnosisStatusENUM.COMPLETED,
        summary: firstLineSummary(markdown),
        markdown,
        model: resolved.modelId,
        inputTokens: String(result.usage.inputTokens),
        outputTokens: String(result.usage.outputTokens),
        costUsd: this.safeCost(resolved.modelId, result.usage),
      },
    );
    if (!done.affected) {
      this.log.warn(`diagnosis ${diagnosisId}: no longer RUNNING at completion (swept?) — skipping usage post + event`);
      return;
    }

    // 6. Meter the spend (single attempt, never retried). A billing-post failure
    //    keeps the diagnosis COMPLETED and only stamps an advisory USAGE_POST_FAILED.
    await this.recordUsage(diagnosis, resolved, result.usage);

    // 7. The diagnosis result is durable — signal success regardless of billing.
    this.events.emit('diagnosis.completed', { diagnosisId, organizationId, flowId, flowRunId });
  }

  /**
   * Org-scoped context read. The run row (with `flowSnapshot` addSelect'd like
   * `RunsQueryService.get`) supplies the graph summary + run error; `findByRunId`
   * supplies per-vertex SUMMARIES only — the `select:false` payload columns are
   * never touched (we never call `findPayload`).
   */
  private async assembleContext(diagnosis: FlowDiagnosis): Promise<DiagnosisContext> {
    const { organizationId, flowRunId } = diagnosis;

    const run = await this.runRead.createQueryBuilder('run').where('run.flowRunId = :flowRunId', { flowRunId }).andWhere('run.organizationId = :organizationId', { organizationId }).addSelect(['run.flowSnapshot']).getOne();
    if (!run) throw new Error(`FlowRun ${flowRunId} not found for org ${organizationId} (diagnosis ${diagnosis.diagnosisId})`);

    const vertexResults = await this.vertexResults.findByRunId(organizationId, flowRunId);
    const failing = vertexResults.filter((v) => v.status === VertexResultStatusENUM.FAILED || v.status === VertexResultStatusENUM.TIMED_OUT);

    // Resolve Assist AI metadata for each DISTINCT failing componentId.
    const componentNotes: Record<string, DiagnosisComponentNote> = {};
    for (const componentId of new Set(failing.map((v) => v.componentId))) {
      if (!componentId) continue;
      componentNotes[componentId] = await this.componentAiMetadata.resolveForComponent(componentId);
    }

    return buildDiagnosisContext({
      run: {
        flowRunId: run.flowRunId,
        flowId: run.flowId,
        status: String(run.status),
        error: run.error ?? null,
        startedAt: run.startedAt ?? null,
        finishedAt: run.finishedAt ?? null,
        flowSnapshot: run.flowSnapshot ?? null,
      },
      vertexResults,
      componentNotes,
    });
  }

  /**
   * Meter the diagnosis spend on token-svc.
   *
   * tierKey CONTINGENCY (recorded in the task-4 report): token-svc's UsageService
   * fails LOUD on a `KF_TIER` post that lacks `tierKey`+`tierVersion`, and
   * `resolveForOrg` yields NEITHER (Assist configs are direct provider keys, not
   * tier-routed). So platform-sourced diagnosis usage cannot post as KF_TIER. We
   * post ALL diagnosis usage as `BYO` (cost recorded, flux credits waived) and mark
   * platform-key usage with `metadata.assistPlatformKey:true` so a later true-up
   * can reconcile the platform-funded spend. The `assistant` flag is NEVER set —
   * auto-diagnosis is a metered feature, not the bundled (waived) Assistant.
   */
  private async recordUsage(diagnosis: FlowDiagnosis, resolved: Extract<ResolvedAssistConfig, { status: 'OK' }>, usage: LlmUsage): Promise<void> {
    const { diagnosisId, organizationId, flowId, flowRunId } = diagnosis;
    const platformKey = resolved.source === 'platform';
    const body: PostAdminUsageDTO = {
      orgId: organizationId,
      name: 'auto_diagnosis',
      occurredAt: new Date().toISOString(),
      llm: resolved.provider.toLowerCase(),
      model: resolved.modelId,
      inputTokens: String(usage.inputTokens),
      outputTokens: String(usage.outputTokens),
      cacheWriteTokens: String(usage.cacheCreationTokens),
      cacheReadTokens: String(usage.cacheReadTokens),
      idempotencyKey: diagnosisId,
      providerSource: ProviderSourceENUM.BYO,
      metadata: { flowId, flowRunId, diagnosisId, ...(platformKey ? { assistPlatformKey: true } : {}) },
    };
    try {
      await this.tokenSvc.recordUsageAdmin(body);
    } catch (err) {
      this.log.warn(`diagnosis ${diagnosisId}: token-svc usage post failed (diagnosis stays COMPLETED, flagging USAGE_POST_FAILED): ${err instanceof Error ? err.message : String(err)}`);
      await this.diagWrite.update({ diagnosisId, organizationId }, { failReason: 'USAGE_POST_FAILED' });
    }
  }

  /** Cost via CostCalculatorService; null (not a failure) when the model is uncatalogued. */
  private safeCost(modelId: string, usage: LlmUsage): string | null {
    try {
      return this.cost.calculate({ modelId, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheCreationTokens: usage.cacheCreationTokens, cacheReadTokens: usage.cacheReadTokens }).costUsd;
    } catch (err) {
      this.log.warn(`diagnosis cost calc failed for model=${modelId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async markFailed(diagnosis: FlowDiagnosis, failReason: DiagnosisFailReason): Promise<void> {
    const { diagnosisId, organizationId, flowId, flowRunId } = diagnosis;
    // Guard status='RUNNING' so a boot sweep that already terminalized the row is
    // not resurrected; we won the CAS above so the row is RUNNING in the normal case.
    await this.diagWrite.update({ diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.RUNNING }, { status: FlowDiagnosisStatusENUM.FAILED, failReason });
    this.events.emit('diagnosis.failed', { diagnosisId, organizationId, flowId, flowRunId, failReason });
  }
}

/**
 * First non-empty line, stripped of leading markdown heading/list markers and
 * inline emphasis, capped. The prompt asks the model to open with a heading-less
 * summary line; this defends against a model that still prefixes one.
 */
function firstLineSummary(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  return line
    .replace(/^#+\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/[*_`]/g, '')
    .trim()
    .slice(0, 500);
}
