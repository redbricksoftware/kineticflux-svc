import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, UpdateResult } from 'typeorm';
import { AssistProviderENUM, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import type { KeyedUsage } from '../../token-svc/entities/unsent-usage.entity.js';
import { buildLlmProvider, apiKeyCredential, METERED_LLM_MAX_RETRIES } from '../../assist/llm/provider.factory.js';
import { LlmResponseError, type LlmCompleteResult, type LlmProvider, type LlmUsage } from '../../assist/llm/types.js';
import type { ResolvedAssistConfig } from '../../assist-config/services/assist-config.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { ComponentAIMetadataService } from '../../component-ai-metadata/services/component-ai-metadata.service.js';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { UsageOutboxService, type UsageSettlement } from '../../token-svc/services/usageOutbox.service.js';
import { CreditHoldHeartbeat, type CreditHoldHandle } from '../../budget/services/creditHoldHeartbeat.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { buildDiagnosisContext, type DiagnosisComponentNote, type DiagnosisContext } from './diagnosisContext.util.js';
import { buildDiagnosisMessages } from './diagnosisPrompt.js';

/**
 * Reasons stamped on `FlowDiagnosis.failReason`. Closed vocabulary the REST surface
 * (task 5) + web (task 7) render against.
 *   - LLM_ERROR         — the single LLM attempt threw (non-timeout), the provider
 *                         could not be CONSTRUCTED (BYO baseUrl resolution / SDK
 *                         client), OR Assist could not be resolved at job time
 *                         (backstop; eligibility already gated on it).
 *   - LLM_TIMEOUT       — the 120s AbortController fired during the LLM call.
 *   - CONTEXT_ERROR     — context assembly/redaction failed; NOTHING was sent to
 *                         the LLM (D7 fail-closed).
 *   - USAGE_POST_FAILED — the diagnosis COMPLETED but the token-svc usage post
 *                         failed; status stays COMPLETED, this is an advisory flag.
 *   - ORPHANED          — the boot sweep force-failed a stuck PENDING/RUNNING row
 *                         (see diagnosisSweep.service).
 *
 * ── The one non-terminal member ───────────────────────────────────────────────
 * Four of these say WHY the row is FAILED. `USAGE_POST_FAILED` does not: it rides
 * on a COMPLETED row as an advisory about billing, and the diagnosis it annotates
 * succeeded. That is a deliberate reuse of the column (the alternative was a
 * migration for a flag nothing currently renders — see `stampUsagePostFailed`),
 * and it holds only because the two uses can never collide: the marker is written
 * under a `status = COMPLETED` guard, so it can neither create a FAILED-looking
 * row nor overwrite the reason a row is genuinely terminal for. Anything reading
 * `failReason` must therefore read `status` with it. The shared-dto entity's own
 * doc comment states the same contract.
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
 *
 * Both guarded writes in step 1 and step 5 can lose to the boot sweep, and the two
 * branches answer to one rule: the DB row is the record, and this job never speaks
 * over it. A lost CAS means the work never starts; a lost completion means the
 * result is discarded — but the LLM spend by then is real, so it is still metered.
 * Neither branch emits an event: whoever terminalized the row owns its story.
 *
 * A guarded write REJECTING (a transient DB fault, NOT a lost race) is handled
 * separately so the "never throws" contract holds even under a flaky DB: `run()`
 * wraps `execute()` in a top-level backstop, and the one reject that would also lose
 * billing — the COMPLETED persist throwing after the LLM billed — meters the spend
 * and then force-fails the stuck row (ORPHANED via `markFailed`) so a terminal event
 * still reaches the waiting surfaces whenever the DB recovers enough to record it.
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
    private readonly outbox: UsageOutboxService,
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
    } catch (err) {
      // ── NEVER-throws backstop ──────────────────────────────────────────────
      // The class contract is that run() never throws; the consumer dispatches it
      // fire-and-forget and (since SVC-DIAG-5) awaits it only to hold the
      // concurrency slot, so a throw is not user-visible — but it skips the
      // consumer's own dispatch bookkeeping and surfaces as an unhandled-rejection
      // stack in the logs. execute() routes every EXPECTED failure to markFailed,
      // and the one throw that would ALSO lose billing — the COMPLETED persist
      // rejecting after the LLM already billed — is metered-then-failed at that
      // site, so by the time such a throw could reach here the spend is recorded.
      // What is left for this backstop is the residual raw write that nothing else
      // wraps — the PENDING→RUNNING CAS rejecting on a transient DB fault before
      // any work (and thus any billing) has started. It only LOGS: no terminal
      // event is emitted, because it cannot tell from an arbitrary throw whether
      // the row is in a state an event would agree with, and a disagreeing event
      // is the exact hazard markFailed guards against. The boot sweep converges
      // any row this leaves stuck.
      this.log.error(`diagnosis ${diagnosis.diagnosisId}: run() caught an unexpected throw for org=${diagnosis.organizationId} (contract: run never throws) — swallowing`, err instanceof Error ? err.stack : String(err));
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

    // 4a. Build the provider BEFORE arming the abort. On a BYO baseUrl this resolves
    //     DNS and constructs an SDK client (`buildApiKeyClient` →
    //     `resolveAndValidatePinnedTarget`), and NEITHER accepts an AbortSignal — so
    //     while the timer spanned it, a slow resolver simply ate the budget of the
    //     call it is supposed to bound: `complete` then received an already-aborted
    //     signal and never reached the provider, or a construction failure arriving
    //     after 120s was mis-stamped LLM_TIMEOUT. Constructing first is what makes
    //     DIAGNOSIS_TIMEOUT_MS honest — it is documented as the ceiling on the LLM
    //     call, and `DiagnosisEligibilityService` derives its slot TTL from that
    //     claim. A construction failure is an LLM_ERROR: no call was ever made.
    let provider: LlmProvider;
    try {
      // maxRetries=0: the diagnosis call is metered (recordUsage → token-svc), so an
      // SDK auto-retry after the request reached the provider would double-generate on
      // the provider's bill even though svc meters the org once. This is a single-shot
      // call under the abort below — no SDK retry is intended. See METERED_LLM_MAX_RETRIES.
      provider = await buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) }, { maxRetries: METERED_LLM_MAX_RETRIES });
    } catch (err) {
      this.log.warn(`diagnosis ${diagnosisId}: LLM provider construction failed (no call was made) → LLM_ERROR: ${err instanceof Error ? err.message : String(err)}`);
      await this.markFailed(diagnosis, 'LLM_ERROR');
      return;
    }

    // 4b. SINGLE LLM attempt under a 120s abort. NEVER retried — a retry after a call
    //     that may already have reached the provider double-generates on the provider's
    //     bill. This is now enforced at the SDK layer too: the provider above is built
    //     with maxRetries=0 (METERED_LLM_MAX_RETRIES), so the SDK's own auto-retry is
    //     off — not merely "we only call complete() once".
    const cacheable = resolved.provider !== AssistProviderENUM.OLLAMA;
    const request = { modelId: resolved.modelId, ...buildDiagnosisMessages(context, cacheable) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIAGNOSIS_TIMEOUT_MS);
    let result: LlmCompleteResult;
    try {
      result = await provider.complete(request, controller.signal);
    } catch (err) {
      const reason: DiagnosisFailReason = controller.signal.aborted ? 'LLM_TIMEOUT' : 'LLM_ERROR';
      this.log.warn(`diagnosis ${diagnosisId}: LLM call failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof LlmResponseError) await this.meterSpend(diagnosis, resolved, err.usage, this.safeCost(resolved.modelId, err.usage), holds, creditHold);
      await this.markFailed(diagnosis, reason);
      return;
    } finally {
      clearTimeout(timer);
    }

    // 4c. A cut-off, refused or empty answer is not a diagnosis. The tokens were
    //     spent, so meter them, then fail the row instead of showing half an answer.
    if (result.stopReason !== 'complete' || !result.text.trim()) {
      this.log.warn(`diagnosis ${diagnosisId}: no usable answer (stop reason ${result.stopReason}, ${result.text.length} chars) → LLM_ERROR`);
      await this.meterSpend(diagnosis, resolved, result.usage, this.safeCost(resolved.modelId, result.usage), holds, creditHold);
      await this.markFailed(diagnosis, 'LLM_ERROR');
      return;
    }

    // 5. Persist COMPLETED. Guard status='RUNNING' so a concurrent sweep can't be
    //    clobbered (and vice-versa). summary = first non-empty markdown-stripped line.
    const markdown = result.text;
    // Priced once and reused by the usage post — the row's cost and the amount
    // reported as billed platform spend must be the same number, not two
    // independent calls into a catalog that could be refreshed between them.
    // Computed BEFORE the guarded write because the discard branch below needs it
    // too: the spend is metered whether or not the row is still ours.
    const costUsd = this.safeCost(resolved.modelId, result.usage);
    let done: UpdateResult;
    try {
      done = await this.diagWrite.update(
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
    } catch (err) {
      // ── The COMPLETED persist itself REJECTED ────────────────────────────────
      // Distinct from the 0-affected lost-race below: there the sweep already
      // terminalized the row; HERE the UPDATE threw (a transient DB fault), so its
      // transaction rolled back and the row is still RUNNING with the LLM result
      // unsaved. Two facts are now true and BOTH must be honoured — which is why
      // this is caught at the site and not left to run()'s backstop:
      //
      //  1. The provider was already called and already BILLED. Letting the throw
      //     propagate would skip `meterSpend` entirely — the exact unbilled-spend
      //     leak R1 closed on the platform path. Meter first, best-effort, as the
      //     lost-race branch below does; `meterSpend` cannot reject. Cost was
      //     priced once above and is reused, so the billed figure matches.
      //  2. The row is stuck RUNNING and nothing terminal has been emitted, so the
      //     run-detail/canvas surfaces would hang until the boot-only sweep. Force
      //     it FAILED via `markFailed` — the ONE path that keeps row and event in
      //     agreement: it emits `diagnosis.failed` only after its guarded
      //     RUNNING→FAILED write lands, and stays silent if that write in turn
      //     rejects (DB still down) or matches 0 rows (the sweep beat us). The
      //     reason is ORPHANED — the same marker the sweep stamps on a stuck row —
      //     so however this resolves (we win, the sweep wins, or neither can
      //     write) the terminal reason is identical and no event can name a reason
      //     the row disagrees with.
      this.log.error(
        `diagnosis ${diagnosisId}: COMPLETED persist REJECTED for org=${organizationId} — the LLM result could not be saved. Metering the ` +
          `${resolved.source}-key spend that already happened, then force-failing the stuck RUNNING row (ORPHANED) so the surfaces do not hang.`,
        err instanceof Error ? err.stack : String(err),
      );
      const { posted } = await this.meterSpend(diagnosis, resolved, result.usage, costUsd, holds, creditHold);
      await this.markFailed(diagnosis, 'ORPHANED');
      await posted;
      return;
    }
    if (!done.affected) {
      // ── LOST RACE: the boot sweep terminalized this row while we were mid-call ──
      //
      // Only `DiagnosisSweepService` can move a row out of RUNNING, so this means it
      // force-failed us to FAILED/ORPHANED (the job outlived DIAGNOSIS_ORPHAN_STALE_MS
      // and an svc instance booted in that window). The RESULT is gone — the sweep's
      // row is terminal and re-claiming it would resurrect a status another writer
      // owns. The SPEND is not: the provider was already called and already paid.
      //
      // BILLING DECISION — meter it anyway. Returning here (the old behaviour) put
      // real platform cash on the wire with no usage_event to charge it against,
      // which is precisely the unbilled-platform-spend class R1 closed by introducing
      // providerSource=PLATFORM. It is also the same call `liveCreditHoldId` already
      // makes for a dead credit hold: once the money is spent, "abandon it" would
      // lose the result AND leave the spend unbilled, so we keep the billing half.
      //
      // The cost we accept in exchange is real and worth naming: on a platform-funded
      // diagnosis the org is charged credits for an answer it will never see. That is
      // the better side of the trade because (a) the alternative is an unbilled leak
      // the platform absorbs, unbounded in exactly the scenario that produces it — a
      // rolling deploy while an org's flows are failing in bursts; (b) an org-key
      // (BYO) diagnosis, the common case, is charged nothing either way — its own key
      // already paid the provider and the post only records the cost; and (c) the
      // charge is idempotency-keyed on `diagnosisId`, so an operator who decides a
      // given occurrence deserves a credit can reverse exactly one event, and no
      // replay can double-charge it. `diagnosisResultDiscardedAfterSpend` is what
      // makes that reversible-by-hand story practical: it counts the occurrences
      // instead of leaving them to be reconstructed from logs.
      //
      // The credit hold is unaffected and is still named on the post. The sweep is a
      // pure UPDATE over `flow_diagnoses` — it touches neither Redis nor token-svc —
      // and the lease is released by the consumer's `finally` in THIS process, which
      // has not run yet. So the netting works here exactly as on the normal path.
      //
      // NO EVENT is emitted, in either direction. `diagnosis.completed` would
      // contradict a row that reads FAILED, and `diagnosis.failed` would announce a
      // failReason WE chose over the ORPHANED the sweep actually stamped — the same
      // wrong-reason second event `markFailed` now guards against. The sweep emits
      // nothing by design (it is a data-convergence pass); this branch matches it.
      KFMetrics.diagnosisResultDiscardedAfterSpend.add(1, { source: resolved.source });
      this.log.warn(
        `diagnosis ${diagnosisId}: no longer RUNNING at completion (boot sweep force-failed it to ORPHANED) — the result is DISCARDED, but the ` +
          `${resolved.source}-key LLM spend already happened, so it is still metered (idempotencyKey=${diagnosisId}) rather than silently absorbed. No event emitted.`,
      );
      await (
        await this.meterSpend(diagnosis, resolved, result.usage, costUsd, holds, creditHold)
      ).posted;
      return;
    }

    // 6. Meter the spend. What token-svc does not take is kept and sent again (D105); only
    //    if it could not be kept either is an advisory USAGE_POST_FAILED stamped.
    const { posted } = await this.meterSpend(diagnosis, resolved, result.usage, costUsd, holds, creditHold);

    // 7. The diagnosis result is durable — signal success regardless of billing.
    //    `meterSpend` cannot reject, which is what keeps that unconditional: the
    //    result is committed by the time we get here, and no bookkeeping fault may
    //    hide it from the run-detail and canvas surfaces that wait on this event.
    this.events.emit('diagnosis.completed', { diagnosisId, organizationId, flowId, flowRunId });
    // The hold goes back when `run` ends, so not before the post that names it.
    await posted;
  }

  /**
   * {@link recordUsage} with a hard "never rejects" boundary around it.
   *
   * `run()` is dispatched detached and must not throw, and on the completion path
   * the ONLY thing standing between the committed COMPLETED row and
   * `diagnosis.completed` is this call — so a fault anywhere in the metering path
   * (metrics, logging, an unexpected client throw outside the post's own try) must
   * not cost the caller the event. `recordUsage` already catches the post itself;
   * this is the structural guarantee that stays true if it ever stops.
   */
  private async meterSpend(
    diagnosis: FlowDiagnosis,
    resolved: Extract<ResolvedAssistConfig, { status: 'OK' }>,
    usage: LlmUsage,
    costUsd: string | null,
    holds: UsageReservationHolds,
    creditHold: CreditHoldHandle | null,
  ): Promise<{ posted: Promise<void> }> {
    const report = (err: unknown): void => this.log.error(`diagnosis ${diagnosis.diagnosisId}: usage metering threw unexpectedly — the diagnosis row is unaffected and the result stands`, err instanceof Error ? err.stack : String(err));
    try {
      const { posted } = await this.recordUsage(diagnosis, resolved, usage, costUsd, holds, creditHold);
      return { posted: posted.catch(report) };
    } catch (err) {
      report(err);
      return { posted: Promise.resolve() };
    }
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
   * Concurrent-overspend window: CLOSED (verified against
   * `DiagnosisEligibilityService.reserveCreditsFor` + `runFailure.consumer`). On the
   * PLATFORM path `holds.creditReservationId` is now a REAL atomic reserve, not the
   * old read-only check: gate 11 calls `BudgetGate.reserveCreditsForPlatformCost` →
   * token-svc `reserveCredits`, which decrements the reservation atomically, so the
   * Nth concurrent caller sees the first N-1 holds. The id is carried on
   * `lease.creditReservationId`, handed to `run()` by the consumer as
   * `holds.creditReservationId`, and named on this body. The old check-then-act
   * window — up to DIAGNOSIS_MAX_CONCURRENT_PER_ORG diagnoses each reading the same
   * pre-burst balance and all proceeding — no longer exists. (An ORG-key diagnosis
   * still takes no hold: token-svc waives credits for `BYO`, so there is nothing to
   * reserve and `holds.creditReservationId` is correctly absent — the fail-open null
   * is dropped by `liveCreditHoldId` / the conditional spread below.)
   *
   * The `assistant` flag is NEVER set — auto-diagnosis is a metered feature, not the
   * bundled (waived) Assistant.
   */
  private async recordUsage(
    diagnosis: FlowDiagnosis,
    resolved: Extract<ResolvedAssistConfig, { status: 'OK' }>,
    usage: LlmUsage,
    costUsd: string | null,
    holds: UsageReservationHolds,
    creditHold: CreditHoldHandle | null,
  ): Promise<{ posted: Promise<void> }> {
    const { diagnosisId, organizationId, flowId, flowRunId } = diagnosis;
    const platformKey = resolved.source === 'platform';
    if (platformKey) this.trackBilledPlatformSpend(diagnosis, resolved.modelId, costUsd);
    const creditReservationId = this.liveCreditHoldId(diagnosis, holds, creditHold);
    const body: KeyedUsage = {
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
    const { settled } = await this.outbox.send(body);
    return { posted: settled.then((result) => this.usageSettled(diagnosis, creditReservationId, result)) };
  }

  /**
   * An `expired` hold is reported on the post itself. `liveCreditHoldId` already dropped a
   * hold that the heartbeat PROVED dead, so this is the case it cannot see: the reaper took
   * the hold between the last five-minute tick and the post.
   *
   * NOT a failure and NOT a USAGE_POST_FAILED stamp: the post succeeded and the spend is
   * billed (credits are priced from the event's own cost, not from the hold). The loss is
   * the netting plus the cap guarantee: the capacity went back to the pool mid-diagnosis and
   * may already be re-reserved, so this charge can sit over the allotment. Nothing to
   * repair, the next reserve reads a correct balance.
   */
  private async usageSettled(diagnosis: FlowDiagnosis, creditReservationId: string | null, result: UsageSettlement): Promise<void> {
    const { diagnosisId, organizationId } = diagnosis;
    if (result.outcome === 'posted') {
      if (result.creditHoldStatus !== 'expired') return;
      KFMetrics.creditHoldExpiredAtSettle.add(1, { site: 'auto_diagnosis' });
      this.log.warn(
        `diagnosis ${diagnosisId}: usage post settled against an EXPIRED credit hold ${creditReservationId ?? 'null'} for org=${organizationId} — ` +
          `token-svc's reaper had already reclaimed it, so the capacity may be re-reserved and this charge may be over-cap. The spend IS billed; ` +
          `only the netting was lost. A recurring rate here means the heartbeat interval is too slack for token-svc's max-hold TTL.`,
      );
      return;
    }
    const lost = result.outcome === 'lost';
    this.log.warn(
      `diagnosis ${diagnosisId}: token-svc usage post failed (diagnosis stays COMPLETED, ${lost ? 'flagging USAGE_POST_FAILED' : 'the usage is kept and sent again'}): ${result.error instanceof Error ? result.error.message : String(result.error)}`,
    );
    // Only what will never be charged is marked. (D105)
    if (lost) await this.stampUsagePostFailed(diagnosis);
  }

  /**
   * The durable advisory marker for a lost charge — an ANNOTATION on a completed
   * diagnosis, never a status write, and never load-bearing.
   *
   * Two guards, for two different mistakes:
   *
   *  - `status = COMPLETED` in the WHERE. Unqualified, this update would also fire
   *    on the swept-row path above, overwriting the ORPHANED the sweep stamped with
   *    a marker about billing. `failReason` is the field that says WHY a row is
   *    terminal; a row that is terminal for a different reason must keep saying so,
   *    and the advisory only makes sense on the status it describes.
   *  - try/catch. This runs inside the handler for a token-svc failure, and the
   *    thing that most often accompanies "the network is unhappy" is "the database
   *    is unhappy". A rejection here used to propagate out of `run()` and swallow
   *    `diagnosis.completed` — losing the user's result over a failed footnote
   *    about billing. The WARN above is the record of record either way; this is a
   *    convenience for whoever later reads the row.
   */
  private async stampUsagePostFailed(diagnosis: FlowDiagnosis): Promise<void> {
    const { diagnosisId, organizationId } = diagnosis;
    try {
      const stamped = await this.diagWrite.update({ diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.COMPLETED }, { failReason: 'USAGE_POST_FAILED' });
      if (!stamped.affected) {
        this.log.warn(`diagnosis ${diagnosisId}: USAGE_POST_FAILED marker not stamped — the row is no longer COMPLETED (swept?), and its own failReason must stand. The WARN above is the record of the lost charge.`);
      }
    } catch (err) {
      this.log.warn(`diagnosis ${diagnosisId}: could not stamp the USAGE_POST_FAILED marker (${err instanceof Error ? err.message : String(err)}) — the diagnosis is COMPLETED and unaffected; the WARN above is the record of the lost charge.`);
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
    //
    // The write is wrapped because markFailed is itself on the "run() never throws"
    // path — it runs from every failure branch AND from the COMPLETED-persist-reject
    // handler, and the fault that triggers that handler (a rejecting DB) is precisely
    // the one that can make THIS write reject too. A reject leaves the row RUNNING for
    // the boot sweep to converge, and we emit NOTHING — for the same reason the 0-row
    // case does: we cannot confirm the row reads FAILED, so a terminal event would
    // risk disagreeing with it.
    let failed: UpdateResult;
    try {
      failed = await this.diagWrite.update({ diagnosisId, organizationId, status: FlowDiagnosisStatusENUM.RUNNING }, { status: FlowDiagnosisStatusENUM.FAILED, failReason });
    } catch (err) {
      this.log.error(
        `diagnosis ${diagnosisId}: FAILED/${failReason} write REJECTED for org=${organizationId} — the row stays RUNNING for the boot sweep to converge; not emitting diagnosis.failed (cannot confirm the row is terminal)`,
        err instanceof Error ? err.stack : String(err),
      );
      return;
    }
    // The event must follow the write, exactly as step 5 does. On 0 rows the sweep
    // already stamped ORPHANED, so emitting would announce a SECOND terminal event
    // for one diagnosis, carrying a failReason that disagrees with the row every
    // consumer then reads back — worse than the silence, because the row is already
    // terminal and nothing is waiting on us.
    if (!failed.affected) {
      this.log.warn(`diagnosis ${diagnosisId}: FAILED/${failReason} write matched 0 rows — the boot sweep already terminalized it (ORPHANED); suppressing diagnosis.failed so the row and the event cannot disagree`);
      return;
    }
    this.events.emit('diagnosis.failed', { diagnosisId, organizationId, flowId, flowRunId, failReason });
  }
}

/**
 * Inline emphasis, matched only as complete PAIRS, unwrapped to its content.
 *
 * The order matters: code spans first (so a backticked identifier keeps whatever
 * is inside it), then `**` before `*` (so bold is not mistaken for two italics).
 *
 * The underscore forms are anchored to word boundaries — an opening `_` must
 * follow the start of the line or a space/opening bracket, and its closer must be
 * followed by whitespace, closing punctuation or the end. That is what separates
 * `_emphasis_` from the `_` in `http_request`.
 */
const MARKDOWN_EMPHASIS_PAIRS: ReadonlyArray<readonly [RegExp, string]> = [
  [/`([^`\n]+)`/g, '$1'],
  [/\*\*([^*\n]+)\*\*/g, '$1'],
  [/\*([^*\n]+)\*/g, '$1'],
  [/(^|[\s(["'])__([^_\n]+)__(?=[\s)\].,;:!?"']|$)/g, '$1$2'],
  [/(^|[\s(["'])_([^_\n]+)_(?=[\s)\].,;:!?"']|$)/g, '$1$2'],
];

/**
 * First non-empty line, stripped of leading markdown heading/list markers and
 * paired inline emphasis, capped. The prompt asks the model to open with a
 * heading-less summary line; this defends against a model that still prefixes one.
 *
 * The emphasis strip is pair-anchored rather than a global `[*_\`]` wipe because
 * the wipe did not distinguish a marker from a character inside an identifier —
 * and the prompt explicitly asks the model to name the failing component and
 * vertex, so identifiers are the payload of this line, not decoration.
 * `` `http_request` `` came out as `httprequest` and `flow_run_id` as `flowrunid`:
 * worse than a leftover asterisk, because a mangled name still reads like a real
 * one and matches nothing the user can search the canvas or the docs for.
 *
 * Unpaired markers are deliberately left in place. A lone `*` is arithmetic or a
 * footnote far more often than it is a broken emphasis span, and this line is
 * rendered as plain text.
 */
function firstLineSummary(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  const stripped = line.replace(/^#+\s*/, '').replace(/^[-*+]\s+/, '');
  return MARKDOWN_EMPHASIS_PAIRS.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), stripped)
    .trim()
    .slice(0, 500);
}
