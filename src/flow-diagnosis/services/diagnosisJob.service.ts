import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AssistProviderENUM, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import type { PostAdminUsageWithHoldsDTO } from '../../token-svc/dto/index.js';
import { buildLlmProvider, apiKeyCredential } from '../../assist/llm/provider.factory.js';
import type { LlmCompleteResult, LlmUsage } from '../../assist/llm/types.js';
import type { ResolvedAssistConfig } from '../../assist-config/services/assist-config.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { ComponentAIMetadataService } from '../../component-ai-metadata/services/component-ai-metadata.service.js';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { CreditHoldHeartbeat, type CreditHoldHandle } from '../../budget/services/creditHoldHeartbeat.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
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
 * WS-D/R4 item 3 — the token-svc reservation handles this job's spend should be
 * netted against, taken from the {@link DiagnosisLease} eligibility handed over.
 *
 * Naming a hold on the usage POST is not decoration: token-svc consumes it
 * INSIDE the transaction that records the charge, so the cap gate that runs next
 * sees the freed headroom instead of counting the hold and the charge it was
 * reserving for. Without it, both sit against the org's cap from the moment the
 * usage lands until the lease is released after the job settles — a window in
 * which a second diagnosis (or an Assist turn) can be falsely refused.
 *
 * `creditReservationId` is present only on the platform-key path: an org-key
 * diagnosis posts `BYO`, which token-svc waives credits for, so eligibility
 * takes no credit hold for one (see `DiagnosisEligibilityService`).
 */
export interface UsageReservationHolds {
  creditReservationId?: string | null;
}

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
    private readonly creditHeartbeat: CreditHoldHeartbeat,
  ) {}

  /**
   * WS-D/R4b — keep the credit hold alive for the job's real duration, then
   * settle. Eligibility takes the hold; this method is the only thing that knows
   * how long the work actually takes, so it owns the heartbeat while the
   * consumer keeps owning the release.
   *
   * A diagnosis is bounded by DIAGNOSIS_TIMEOUT_MS (120s) on the LLM call alone,
   * but context assembly reads run + vertex-result rows and the whole job sits
   * behind whatever queueing the event bus imposes, so the total can approach
   * token-svc's 15-minute max-hold TTL. Without the heartbeat the reaper can
   * reclaim the hold mid-diagnosis; with it, the hold lives exactly as long as
   * the work does.
   */
  async run(diagnosis: FlowDiagnosis, holds: UsageReservationHolds = {}): Promise<void> {
    const creditHold = holds.creditReservationId ? this.creditHeartbeat.start(diagnosis.organizationId, holds.creditReservationId) : null;
    try {
      await this.execute(diagnosis, holds, creditHold);
    } finally {
      creditHold?.stop();
    }
  }

  private async execute(diagnosis: FlowDiagnosis, holds: UsageReservationHolds, creditHold: CreditHoldHandle | null): Promise<void> {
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
    // Priced once and reused by the usage post — the row's cost and the amount
    // reported as unbilled platform spend must be the same number, not two
    // independent calls into a catalog that could be refreshed between them.
    const costUsd = this.safeCost(resolved.modelId, result.usage);
    const done = await this.diagWrite.update(
      { diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.RUNNING },
      {
        status: FlowDiagnosisStatusENUM.COMPLETED,
        summary: firstLineSummary(markdown),
        markdown,
        model: resolved.modelId,
        inputTokens: String(result.usage.inputTokens),
        outputTokens: String(result.usage.outputTokens),
        costUsd,
      },
    );
    if (!done.affected) {
      this.log.warn(`diagnosis ${diagnosisId}: no longer RUNNING at completion (swept?) — skipping usage post + event`);
      return;
    }

    // 6. Meter the spend (single attempt, never retried). A billing-post failure
    //    keeps the diagnosis COMPLETED and only stamps an advisory USAGE_POST_FAILED.
    await this.recordUsage(diagnosis, resolved, result.usage, costUsd, holds, creditHold);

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
   * The `providerSource` is the whole billing decision, and it follows which key
   * actually paid the provider:
   *
   *   - `resolved.source === 'org'` (or `'user'`) → `BYO`. The org's own API key
   *     paid the provider directly, so credits are waived and only the cost is
   *     recorded. There is nothing to charge back.
   *   - `resolved.source === 'platform'` → `PLATFORM`. The platform's key funded
   *     the call, so token-svc records the cost AND consumes flux credits for it,
   *     priced from that actual cost at the credit peg. Eligibility gate 11 already
   *     refused to diagnose an org with no credits; this is what finally spends
   *     them, so the gate now guards a real charge rather than a notional one.
   *
   * `KF_TIER` is deliberately never used. It hard-requires `tierKey`+`tierVersion`
   * and prices via `tierRates.resolveForCharge`, but `TierKeyENUM` is the
   * SWIFT/FOCUS/DEEP ROUTING catalog — a tier is a routing decision the run pipeline
   * makes, and auto-diagnosis is not tier-routed (it resolves a direct provider key
   * + modelId from the Assist config). Naming a tier would price the call at a rate
   * it was never served through. `PLATFORM` exists precisely so a tier-less,
   * platform-funded call can be charged at its true cost — see token-svc
   * `usage.service.ts`'s PLATFORM arm (R1, closing SVC-DIAG-16).
   *
   * The charge is derived entirely from the token counts on this body: token-svc
   * prices the event from its OWN catalog, so no cost travels on the wire. `costUsd`
   * here is svc's independent estimate, used for the diagnosis row and for the
   * platform-spend metric — never as the billing basis.
   *
   * KNOWN GAP, now load-bearing: `holds.creditReservationId` is still always absent
   * (eligibility gate 11 calls `BudgetGate.assertCreditsAvailable`, a read-only
   * verdict with no hold, and one that fails OPEN on a token-svc outage). While
   * PLATFORM did not exist that was harmless — no credits were consumed either way.
   * Now that this path really does spend credits, the check-then-act is a genuine
   * overspend window: up to DIAGNOSIS_MAX_CONCURRENT_PER_ORG (3) diagnoses can each
   * read the same pre-burst balance and all proceed. The fix is the credit-side
   * analogue of what R4 already did for cents — `BudgetGate.reserveCredits` +
   * carrying the id on this body — and is tracked separately.
   *
   * The `assistant` flag is NEVER set — auto-diagnosis is a metered feature, not the
   * bundled (waived) Assistant.
   */
  private async recordUsage(diagnosis: FlowDiagnosis, resolved: Extract<ResolvedAssistConfig, { status: 'OK' }>, usage: LlmUsage, costUsd: string | null, holds: UsageReservationHolds, creditHold: CreditHoldHandle | null): Promise<void> {
    const { diagnosisId, organizationId, flowId, flowRunId } = diagnosis;
    const platformKey = resolved.source === 'platform';
    if (platformKey) this.trackBilledPlatformSpend(diagnosis, resolved.modelId, costUsd);
    const creditReservationId = this.liveCreditHoldId(diagnosis, holds, creditHold);
    const body: PostAdminUsageWithHoldsDTO = {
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
      providerSource: platformKey ? ProviderSourceENUM.PLATFORM : ProviderSourceENUM.BYO,
      // R4 item 3: net this charge against the holds eligibility took for it,
      // inside token-svc's usage transaction. Spread conditionally so a
      // fail-open reserve (null id) sends no key at all — matching how the
      // sibling `durationSec`/`tierKey` fields on this wire are built, and
      // keeping the body identical to what it was before this change whenever
      // there is no hold to name.
      ...(creditReservationId ? { creditReservationId } : {}),
      metadata: {
        flowId,
        flowRunId,
        diagnosisId,
        // Kept after R1: which key funded the call is a durable fact about the
        // diagnosis, independent of how it was billed. The companion
        // `unbilledPlatformCostUsd` field is GONE — the spend is billed now, and a
        // marker naming an unrecovered amount would be a lie a future true-up
        // could act on. token-svc persists the authoritative billing source on the
        // row itself (usage_events.provider_source).
        ...(platformKey ? { assistPlatformKey: true } : {}),
      },
    };
    try {
      const { creditHoldStatus } = await this.tokenSvc.recordUsageAdmin(body);
      // The hold's fate, reported on the POST itself since token-svc `4b3e49f`.
      // `liveCreditHoldId` above already dropped a hold the heartbeat PROVED
      // dead, so an `expired` here is the case it structurally cannot see: the
      // reaper took the hold between the last five-minute tick and this POST.
      //
      // NOT a failure and NOT a USAGE_POST_FAILED stamp — the post succeeded and
      // the spend is billed (credits are priced from the event's own cost, not
      // from the hold). The loss is the netting plus the cap guarantee: the
      // capacity went back to the pool mid-diagnosis and may already be
      // re-reserved, so this charge can sit over the allotment. Nothing to
      // repair — the next reserve reads a correct balance — so it is reported,
      // not raised.
      if (creditHoldStatus === 'expired') {
        KFMetrics.creditHoldExpiredAtSettle.add(1, { site: 'auto_diagnosis' });
        this.log.warn(
          `diagnosis ${diagnosisId}: usage post settled against an EXPIRED credit hold ${creditReservationId ?? 'null'} for org=${organizationId} — ` +
            `token-svc's reaper had already reclaimed it, so the capacity may be re-reserved and this charge may be over-cap. The spend IS billed; ` +
            `only the netting was lost. A recurring rate here means the heartbeat interval is too slack for token-svc's max-hold TTL.`,
        );
      }
    } catch (err) {
      this.log.warn(`diagnosis ${diagnosisId}: token-svc usage post failed (diagnosis stays COMPLETED, flagging USAGE_POST_FAILED): ${err instanceof Error ? err.message : String(err)}`);
      await this.diagWrite.update({ diagnosisId, organizationId }, { failReason: 'USAGE_POST_FAILED' });
    }
  }

  /**
   * WS-D/R4b — the credit hold to name on the usage POST, or null if it died.
   *
   * ── What "re-gate on expired" means once the diagnosis has already run ────
   * The heartbeat flips the handle dead when token-svc reports the hold
   * `expired` (reaper reclaimed it) or `noop` (already released/consumed). By
   * the time we are here the LLM call has happened and the money is spent, so
   * "re-gate" cannot mean "refuse" — throwing the work away would lose the
   * result AND leave real spend unbilled. It means exactly two things:
   *
   *  1. Do not name the dead id. The capacity behind an expired reservation was
   *     handed back and may already belong to a DIFFERENT hold, so consuming it
   *     would settle someone else's reservation with this diagnosis's charge.
   *  2. Let the next diagnosis's reserve see the truth. Nothing to do — an
   *     expired hold is already out of `heldCredits`, so the next gate reads a
   *     correct balance on its own.
   *
   * Dropping the id costs nothing but the netting, and a dead hold has nothing
   * left to net. VERIFIED against token-svc `4e32e65`: the PLATFORM arm computes
   * `creditsChargedMicro` from the event's own `costCents` and the peg, and
   * records it independently of `holds.creditReservationId`, which only drives
   * `CreditReservationService.consumeIn`. So the hold is the belt and the
   * post-time charge is the suspenders — the org is billed correctly either way.
   *
   * WARN, not debug: a hold dying under an active heartbeat means either
   * token-svc was unreachable for longer than the max-hold TTL or its reaper is
   * racing the heartbeat, and both are worth seeing.
   */
  private liveCreditHoldId(diagnosis: FlowDiagnosis, holds: UsageReservationHolds, creditHold: CreditHoldHandle | null): string | null {
    if (!holds.creditReservationId) return null;
    if (creditHold && !creditHold.isAlive()) {
      this.log.warn(
        `diagnosis ${diagnosis.diagnosisId}: credit hold ${holds.creditReservationId} died mid-diagnosis — posting usage WITHOUT it. The charge still lands (token-svc prices PLATFORM credits from actual cost, not from the hold); only the netting is lost, and the hold is already out of heldCredits.`,
      );
      return null;
    }
    return holds.creditReservationId;
  }

  /**
   * Record one platform-funded diagnosis. Volume and money are both worth watching
   * — platform-key diagnoses are spend the platform fronts and then recovers in
   * credits, so a spike is a cost signal even though it is no longer a leak.
   *
   * An uncatalogued model yields a null cost — the occurrence still counts (that is
   * why there are two counters), but the money is unknown and reported as such
   * rather than as zero. Note this is svc's OWN estimate; the authoritative charge
   * is token-svc's, priced from its catalog.
   */
  private trackBilledPlatformSpend(diagnosis: FlowDiagnosis, modelId: string, costUsd: string | null): void {
    const { diagnosisId, organizationId } = diagnosis;
    KFMetrics.diagnosisBilledPlatformSpend.add(1, { model: modelId, priced: costUsd !== null });
    if (costUsd !== null) {
      KFMetrics.diagnosisBilledPlatformCostMicroUsd.add(Math.round(Number(costUsd) * 1_000_000), { model: modelId });
    }
    this.log.debug(`diagnosis ${diagnosisId}: platform-key spend of ${costUsd === null ? 'an unpriced amount' : `$${costUsd}`} charged back to org=${organizationId} as providerSource=PLATFORM`);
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
