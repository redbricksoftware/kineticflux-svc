import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { Flow, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, FlowRunKindENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { acquireSemaphoreSlot, releaseSemaphoreSlot } from '../../shared/rateLimit/redisSemaphore.js';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util.js';
import { isPlatformIncidentRunError } from '../../runs/platformIncidentError.util.js';
import { DIAGNOSIS_TIMEOUT_MS } from './diagnosisJob.service.js';
import { DIAGNOSIS_MAX_OUTPUT_TOKENS } from './diagnosisPrompt.js';
import { recordPricingMiss } from '../../cost/pricingMiss.js';
import { computeErrorSignature } from './errorSignature.util.js';

/**
 * How many diagnoses one org may have in flight at once, across ALL svc pods.
 *
 * SVC-DIAG-5: nothing used to bound this. `KFEventEmitterV2.emit` is a synchronous
 * `EventEmitter2.emit` — handlers are never awaited — and the consumer then
 * dispatched the job detached, so N terminal failures in a burst produced N
 * concurrent LLM calls, each holding a 120s AbortController. A shared upstream
 * outage that fails 200 of an org's flows at once is exactly that burst, and the
 * per-(org, flow) SAME_ERROR/cooldown de-dupe does not collapse it because the
 * failures span flows.
 *
 * 3 is deliberately low: a diagnosis is a background nicety with a 120s ceiling,
 * so the cost of deferring one to the flow's next failure is far below the cost of
 * a fan-out. Override via `DIAGNOSIS_MAX_CONCURRENT_PER_ORG`; `requirePosIntEnv`
 * refuses to boot on a malformed value rather than silently unbounding the cap.
 */
const DIAGNOSIS_MAX_CONCURRENT_PER_ORG = requirePosIntEnv('DIAGNOSIS_MAX_CONCURRENT_PER_ORG', process.env.DIAGNOSIS_MAX_CONCURRENT_PER_ORG, 3);

/**
 * Ceiling on how long a slot may be held before Redis reclaims it. Derived from the
 * job's own hard timeout plus headroom for context assembly, the status writeback
 * and the token-svc usage post — a slot that lapses while its holder is still
 * working would hand the same slot to a second job and defeat the bound.
 */
const DIAGNOSIS_SLOT_TTL_MS = DIAGNOSIS_TIMEOUT_MS + 60_000;

/**
 * Upper-bound token shape of ONE diagnosis call, used ONLY to size the pre-flight
 * budget reservation. Over-estimating is the safe direction: the hold is released
 * the moment the job settles, and the real spend is reconciled by the usage post.
 * Output is the provider-enforced cap; input is a generous bound on a context of
 * flow snapshot + failing-vertex summaries + component notes.
 */
const DIAGNOSIS_ESTIMATED_INPUT_TOKENS = 30_000;

const diagnosisInflightKey = (organizationId: string): string => `kf:diag:org:${organizationId}:inflight`;

/**
 * Resources held on behalf of a diagnosis that has been handed to the job: the
 * cross-pod concurrency slot and — on the platform-key path only — the token-svc
 * credit hold. The CALLER that receives a `created` result owns releasing these
 * via {@link DiagnosisEligibilityService.releaseLease} once the job settles —
 * every path that does NOT hand a row over releases them internally first.
 *
 * A `null` field means nothing was held (fail-open reservation, unconfigured org,
 * or — for `creditReservationId` — an org-key diagnosis, which consumes no
 * credits) and there is nothing to give back.
 */
export interface DiagnosisLease {
  slotToken: string | null;
  creditReservationId: string | null;
}

/**
 * Ordered skip vocabulary for the 11 eligibility gates. Every non-insert outcome
 * of {@link DiagnosisEligibilityService.evaluateAndCreate} resolves to exactly
 * one of these. Task 4's job + task 5's REST surface treat the `created` arm as
 * the only "work happened" signal.
 */
export type DiagnosisSkipReason =
  | 'KILL_SWITCH'
  | 'FLOW_NOT_FOUND'
  | 'DISABLED'
  | 'NOT_FULL_RUN'
  | 'RUN_NOT_FOUND'
  | 'PLATFORM_INCIDENT'
  | 'NO_ERROR_CONTEXT'
  | 'DELIBERATE_HALT'
  | 'SAME_ERROR'
  | 'COOLDOWN'
  | 'ASSIST_NOT_CONFIGURED'
  | 'CONCURRENCY_LIMIT'
  | 'BUDGET'
  // SVC-SEC-054 ruling #18 — gate 11 could not reach a credit verdict, so the
  // diagnosis was not admitted. Kept SEPARATE from 'BUDGET' because they mean
  // opposite things to whoever reads the skip: 'BUDGET' says the org is out of
  // credits (their problem, their action), this says token-svc was unreachable
  // (our problem, no action). Folding them together would show operators a
  // platform-wide spike of orgs "out of credits" during a billing outage.
  | 'BUDGET_CHECK_UNAVAILABLE'
  | 'LOCK_BUSY';

export type EvaluateAndCreateResult = { created: FlowDiagnosis; lease: DiagnosisLease } | { skipped: DiagnosisSkipReason };

/** Loose read of the FlowRun.error jsonb — its shape varies by producer ({type,message} from the
 *  reconciler/sweep; {errorType,errorMessage} from the terminal bridge). Read both spellings. */
interface RunErrorJson {
  type?: string | null;
  errorType?: string | null;
  code?: string | null;
  errorCode?: string | null;
  message?: string | null;
  errorMessage?: string | null;
}

/** The producer-agnostic `type` of a FlowRun.error jsonb (both spellings). */
function readRunErrorType(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const e = error as RunErrorJson;
  return e.type ?? e.errorType ?? null;
}

/**
 * Whether a FlowRun.error jsonb carries content that would actually shape the
 * error signature — i.e. at least one field {@link computeErrorSignature} reads:
 * `type`/`errorType`, `code`/`errorCode`, or `message`/`errorMessage`, populated
 * with a non-empty value. Gate 6 uses this instead of a bare truthiness check on
 * the object: a present-but-EMPTY `{}` (or one whose only signature-contributing
 * fields are blank strings) is truthy but contributes nothing beyond `'\n\n\n'`
 * to the signature, so a run with zero FAILED/TIMED_OUT vertices and such an
 * error must skip as NO_ERROR_CONTEXT rather than buy a paid diagnosis of an
 * all-null context.
 */
function hasMeaningfulRunError(error: RunErrorJson | null): boolean {
  if (!error) return false;
  return [error.type, error.errorType, error.code, error.errorCode, error.message, error.errorMessage].some(
    (field) => field != null && (typeof field !== 'string' || field.trim().length > 0),
  );
}

/**
 * Ceil a decimal-dollar string (a `numeric(12,6)`-encoded `costUsd`, always
 * non-negative) to whole integer cents WITHOUT IEEE-754 drift. The naive
 * `Math.ceil(Number(costUsd) * 100)` over-counts by a cent at binary-fraction
 * boundaries — `Number('0.070000') * 100` is `7.000000000000001`, so `ceil`
 * yields 8¢ for a true 7¢ cost. At a credit boundary that inflated hold can force
 * a spurious BUDGET skip for an org that could afford the real cost.
 *
 * Scaling the decimal string textually by two places is exact: the whole-cents
 * digits are the integer part plus the first two fractional digits, and any
 * non-zero digit BEYOND the second fractional place rounds the cent UP (the hold
 * must never under-estimate). Falls back to the float path only for a value that
 * is not a plain non-negative decimal string — `toFixed` never produces one, but
 * this keeps the estimate from throwing on an unexpected input.
 */
function ceilCentsFromDollarString(costUsd: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(costUsd.trim());
  if (!match) return String(Math.ceil(Number(costUsd) * 100));
  const frac = match[2] ?? '';
  const wholeCents = BigInt(match[1] + frac.slice(0, 2).padEnd(2, '0'));
  const subCent = frac.slice(2);
  return (/[1-9]/.test(subCent) ? wholeCents + 1n : wholeCents).toString();
}

/**
 * AUTODIAG task 3 — the eligibility trigger. Consumes a terminal run-failure and
 * decides, through 11 ordered gates, whether to create a PENDING FlowDiagnosis
 * row. The final insert runs under a per-(org, flow) Postgres advisory lock so
 * that concurrent failures of the same flow elect exactly one diagnosis winner.
 *
 * Reads use the `'read'` replica; the insert uses the writer. Every query is
 * org-scoped (the dev/CI missing-org-filter guard throws otherwise).
 *
 * Two of the gates cost something outside this process and are therefore RELEASABLE
 * rather than pure predicates — the concurrency slot (gate 10) and the credit hold
 * (gate 11). They are taken in that order, cheapest-to-give-back first, and a
 * `created` result hands both to the caller as a {@link DiagnosisLease}. Every other
 * exit releases them before returning; see {@link releaseLease}.
 */
@Injectable()
export class DiagnosisEligibilityService {
  private readonly log = new Logger(DiagnosisEligibilityService.name);

  constructor(
    @InjectRepository(FlowDiagnosis) private readonly diagWrite: Repository<FlowDiagnosis>,
    @InjectRepository(FlowDiagnosis, 'read') private readonly diagRead: Repository<FlowDiagnosis>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly vertexResults: FlowRunVertexResultService,
    private readonly assistConfig: AssistConfigService,
    private readonly budget: BudgetGate,
    private readonly events: KFEventEmitterV2,
    private readonly cost: CostCalculatorService,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async evaluateAndCreate(payload: { organizationId: string; flowRunId: string }): Promise<EvaluateAndCreateResult> {
    const { organizationId, flowRunId } = payload;

    // Gate 1 — kill switch. Read at CALL time (not module load) so ops can flip it
    // without a redeploy and tests can toggle it per-case. Only an explicit
    // 'false' disables; unset/anything-else leaves auto-diagnosis on.
    if (process.env.AUTO_DIAGNOSIS_ENABLED === 'false') return { skipped: 'KILL_SWITCH' };

    // Gate 2 — the failed run itself (org-scoped).
    const run = await this.runRead.findOne({ where: { flowRunId, organizationId } });
    if (!run) return { skipped: 'RUN_NOT_FOUND' };

    // Gate 3 — platform incident, not a flow defect. Runs force-FAILED by a svc
    // sweeper (boot reconciler, agent-offline sweep) carry a `run.error.type` from
    // the closed PLATFORM_INCIDENT_RUN_ERROR vocabulary. Diagnosing those asks an
    // LLM "why did the svc pod restart?" — a guaranteed-useless answer we would pay
    // for once per affected flow. Sits FIRST among the run-derived gates because the
    // storm it exists to stop is a boot-time burst: every stranded run in the fleet
    // emits run.failed at once, and the per-(org, flow) SAME_ERROR/cooldown de-dupe
    // does NOT collapse a fan-out that spans flows.
    const runErrorType = readRunErrorType(run.error);
    if (isPlatformIncidentRunError(runErrorType)) {
      this.log.debug(`diagnosis skipped for run=${flowRunId}: platform-incident origin (error.type=${runErrorType})`);
      return { skipped: 'PLATFORM_INCIDENT' };
    }

    // Gate 4 — the owning flow (org-scoped) + feature toggle.
    const flow = await this.flowRead.findOne({ where: { flowId: run.flowId, organizationId } });
    if (!flow) return { skipped: 'FLOW_NOT_FOUND' };
    if (!flow.autoDiagnoseEnabled) return { skipped: 'DISABLED' };

    // Gate 5 — only whole-graph runs. A PARTIAL run exercises a subgraph and its
    // failure is not representative of the flow's health.
    if (run.kind !== FlowRunKindENUM.FULL) return { skipped: 'NOT_FULL_RUN' };

    // Gate 6 — build the error signature from the failing vertices + run.error.
    const vertexResults = await this.vertexResults.findByRunId(organizationId, flowRunId);
    const failingVertices = vertexResults.filter((v) => v.status === VertexResultStatusENUM.FAILED || v.status === VertexResultStatusENUM.TIMED_OUT);
    const runErr = (run.error ?? null) as RunErrorJson | null;
    if (failingVertices.length === 0 && !hasMeaningfulRunError(runErr)) return { skipped: 'NO_ERROR_CONTEXT' };
    // A Halt on an error branch fails the run because its author asked for that, so
    // there is no defect to explain and no reason to spend the org's credits.
    if (failingVertices.length === 0 && runErrorType === 'Halt') return { skipped: 'DELIBERATE_HALT' };
    const signature = computeErrorSignature({
      errorType: runErrorType,
      errorCode: runErr?.code ?? runErr?.errorCode ?? null,
      message: runErr?.message ?? runErr?.errorMessage ?? null,
      failingVertices: failingVertices.map((v) => ({ vertexId: v.vertexId, componentId: v.componentId, errorCode: v.error?.code ?? null })),
    });

    // Gates 7-8 — same-error de-dupe + cooldown (outer check on the read replica;
    // re-checked writer-consistently inside the lock).
    const dedupe = await this.evaluateSameErrorOrCooldown(this.diagRead, organizationId, run.flowId, signature, flow.autoDiagnoseCooldownHours, Date.now());
    if (dedupe) return { skipped: dedupe };

    // Gate 9 — Assist must be configured for this org to run the diagnosis.
    const assist = await this.assistConfig.resolveForOrg(organizationId);
    if (assist.status !== 'OK') return { skipped: 'ASSIST_NOT_CONFIGURED' };

    // Gate 10 — bound this org's in-flight diagnoses across ALL pods. Sits ahead of
    // the budget call so a burst costs one Redis round-trip per event instead of one
    // token-svc round-trip per event.
    //
    // Fail CLOSED on a Redis error: a concurrency cap that evaporates the moment
    // Redis is degraded is not a cap, and this one guards spend. A skipped diagnosis
    // is recoverable (the flow's next failure outside the cooldown gets one); an
    // unbounded LLM fan-out is not.
    const lease: DiagnosisLease = { slotToken: null, creditReservationId: null };
    const slotToken = randomUUID();
    let admitted: boolean;
    try {
      admitted = await acquireSemaphoreSlot(this.redis, diagnosisInflightKey(organizationId), DIAGNOSIS_MAX_CONCURRENT_PER_ORG, DIAGNOSIS_SLOT_TTL_MS, slotToken);
    } catch (err) {
      this.log.warn(`diagnosis concurrency slot unavailable for org=${organizationId} (redis error) — failing closed: ${err instanceof Error ? err.message : String(err)}`);
      return { skipped: 'CONCURRENCY_LIMIT' };
    }
    if (!admitted) {
      this.log.debug(`diagnosis concurrency cap (${DIAGNOSIS_MAX_CONCURRENT_PER_ORG}) reached for org=${organizationId} — skipping run=${flowRunId}`);
      return { skipped: 'CONCURRENCY_LIMIT' };
    }
    lease.slotToken = slotToken;

    // From here every exit owes a release. `handedOff` flips only on the one path
    // that transfers ownership of the lease to the caller.
    let handedOff = false;
    try {
      // Gate 11 — org must have flux credits.
      //
      // A HOLD, not the read-only check, on the platform-key path where R1 made a
      // diagnosis genuinely consume credits — see {@link reserveCreditsFor}. The
      // read-only verdict is check-then-act with no hold, so every member of a
      // burst passes the same pre-burst balance snapshot and the org overshoots by
      // the whole burst; token-svc decrements the reservation atomically, so the
      // Nth concurrent caller sees the first N-1 holds.
      //
      // SVC-SEC-054 ruling #18: a token-svc outage now SKIPS here rather than
      // proceeding unmetered — an auto-diagnosis is an unattended, LLM-driven
      // spend nobody asked for at that moment, which makes it the least
      // defensible thing to let run un-gated during a billing outage. Skipping
      // is also the cheapest possible failure: the run is already over, and the
      // next failing run re-evaluates.
      try {
        // diag-1: pass the modelId, NOT a pre-computed estimate. The estimate is
        // used ONLY on the platform arm, so computing it here fired a spurious
        // estimate-time pricing-miss for an uncatalogued BYO model whose branch
        // ignores the value. reserveCreditsFor now prices only when it will spend.
        await this.reserveCreditsFor(organizationId, assist.source, assist.modelId, lease);
      } catch (err) {
        if (err instanceof BudgetGateUnavailableException) return { skipped: 'BUDGET_CHECK_UNAVAILABLE' };
        if (err instanceof BudgetExceededException) return { skipped: 'BUDGET' };
        throw err;
      }

      const result = await this.insertUnderLock(organizationId, run, signature, flow.autoDiagnoseCooldownHours);
      if ('skipped' in result) return result;
      handedOff = true;
      return { created: result.created, lease };
    } finally {
      if (!handedOff) await this.releaseLease(organizationId, lease);
    }
  }

  /**
   * The credits half of gate 11.
   *
   * ── Why this is a HOLD on the platform path and only a check elsewhere ────
   * R1 made a platform-key diagnosis genuinely consume flux credits
   * (`providerSource=PLATFORM`, priced from actual cost at the credit peg). That
   * turned the old read-only `assertCreditsAvailable` into the same
   * check-then-act race the budget dimension already fixed: the verdict carries
   * no hold, so every member of a burst reads the same pre-burst balance and all
   * of them proceed. The Redis semaphore caps that burst at
   * DIAGNOSIS_MAX_CONCURRENT_PER_ORG, so the overspend is bounded — but bounded
   * is not zero, and it is real money now. An atomic reserve makes the Nth
   * caller see the first N-1 holds.
   *
   * An ORG-key diagnosis is untouched: token-svc waives credits for `BYO`, so
   * there is no charge to reserve against and holding credits for one would
   * refuse work that costs the org nothing. It keeps the read-only gate exactly
   * as R1 left it — R1's reasoning stands, that without SOME credits gate a
   * credit-less org could still drive platform spend.
   *
   * ── Why the reserve REPLACES rather than precedes the check ───────────────
   * `credit/reserve` subsumes `credit/check`: it evaluates the same billing and
   * allotment conditions and refuses with the same CREDITS/BILLING blockers,
   * which BudgetGate renders into the identical `BudgetExceededException`. Doing
   * both would be a wasted round-trip on a path that already makes several. It
   * IS strictly stricter — an org with some credits but not enough for THIS
   * diagnosis now skips where it previously proceeded. That tightening is the
   * point.
   *
   * ── Why no idempotency key ────────────────────────────────────────────────
   * There is no stable identifier for this unit of work yet: the FlowDiagnosis
   * row is inserted two steps later, so `diagnosisId` does not exist here. The
   * available alternative — keying on `flowRunId` — would be actively wrong,
   * because two concurrent attempts for the same run would be handed the SAME
   * reservation id and the first one's release would free a hold the second is
   * still relying on. A duplicate hold is self-correcting instead: every exit
   * from this method releases, and the semaphore bounds how many can coexist.
   *
   * Falls back to the read-only gate whenever no hold was taken for a reason
   * that is OUR fault (a replayed/mismatched key, a stalled token-svc reaper, an
   * unpriceable model, a bad peg) so the credits gate itself never silently
   * disappears along with the hold.
   *
   * ── The job re-resolves the Assist config, so `source` can differ by then ──
   * Both directions of that TOCTOU are benign. Held-but-not-charged (we saw
   * platform, the job resolves org and posts BYO): the hold is simply released
   * unconsumed. Charged-but-not-held (we saw org, the job resolves platform):
   * the charge lands without netting, which is exactly the pre-R4b behaviour,
   * and the org still passed the read-only credits gate on the way in.
   *
   * ── Degraded token-svc ────────────────────────────────────────────────────
   * All three calls are ADMISSION → `'deny'` (SVC-SEC-054 ruling #18). They run
   * before `insertUnderLock`, so no FlowDiagnosis row exists and no LLM call has
   * been made; the caller turns the resulting
   * {@link BudgetGateUnavailableException} into a `BUDGET_CHECK_UNAVAILABLE`
   * skip. Note that the third call still runs when the reserve came back
   * without a hold for a NON-degraded reason (bad peg, replayed key) — in that
   * case token-svc is healthy and the read-only gate gets a real verdict.
   */
  private async reserveCreditsFor(organizationId: string, source: 'user' | 'org' | 'platform', modelId: string, lease: DiagnosisLease): Promise<void> {
    if (source !== 'platform') {
      await this.budget.assertCreditsAvailable(organizationId, 'deny');
      return;
    }

    // diag-1: price the diagnosis ONLY on the arm that spends. On the BYO
    // (org/user) arm above we never reach here, so an uncatalogued BYO model no
    // longer emits a spurious `flow_diagnosis_estimate` pricing-miss at
    // eligibility time — the real BYO spend, and any genuine miss, are metered by
    // the usage post after the fact.
    const estimatedCostCents = this.estimateDiagnosisCostCents(modelId);
    const credit = await this.budget.reserveCreditsForPlatformCost(organizationId, estimatedCostCents, 'deny');
    lease.creditReservationId = credit.reservationId;
    if (!credit.reservationId) await this.budget.assertCreditsAvailable(organizationId, 'deny');
  }

  /**
   * Give back whatever a {@link DiagnosisLease} still holds. Idempotent (each field
   * is cleared as it is released) and never throws — it runs on cleanup paths,
   * including the consumer's `finally` after the job settles, where a throw would
   * become an unhandled rejection.
   *
   * A failed slot release is not retried: the slot carries its own expiry score, so
   * the worst case is one slot unavailable for the remainder of its TTL.
   */
  async releaseLease(organizationId: string, lease: DiagnosisLease): Promise<void> {
    const { slotToken, creditReservationId } = lease;
    lease.slotToken = null;
    lease.creditReservationId = null;
    if (slotToken) {
      try {
        await releaseSemaphoreSlot(this.redis, diagnosisInflightKey(organizationId), slotToken);
      } catch (err) {
        this.log.warn(`diagnosis slot release failed for org=${organizationId} — it will lapse via its ${DIAGNOSIS_SLOT_TTL_MS}ms expiry: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // BudgetGate.releaseCredits is already fire-and-forget and swallows its own
    // errors. It stays unconditional even though the job's usage post may have
    // consumed the hold already: token-svc's release is idempotent and answers
    // `noop` for a hold that is no longer held, so a consumed hold and a
    // released one cannot be double-freed.
    if (creditReservationId) await this.budget.releaseCredits(organizationId, creditReservationId);
  }

  /**
   * Upper-bound cost of one diagnosis in integer cents, for the pre-flight
   * reservation only. `'0'` for an uncatalogued model — the same posture
   * `AssistService.estimateTurnCostCents` takes: we do not block a diagnosis because
   * we cannot price its model, and the real spend is metered after the fact.
   */
  private estimateDiagnosisCostCents(modelId: string): string {
    if (!this.cost.isKnownModel(modelId)) {
      recordPricingMiss(this.log, 'flow_diagnosis_estimate', modelId);
      return '0';
    }
    const { costUsd } = this.cost.calculate({
      modelId,
      inputTokens: DIAGNOSIS_ESTIMATED_INPUT_TOKENS,
      outputTokens: DIAGNOSIS_MAX_OUTPUT_TOKENS,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    });
    return ceilCentsFromDollarString(costUsd);
  }

  /**
   * Gates 7-8, as two independent reads that honor the documented intent: a
   * recurring identical failure that was already diagnosed is NEVER re-diagnosed,
   * regardless of how old it is OR of other-error diagnoses that have since become
   * the newest row for this (org, flow).
   *
   * Gate 7 (SAME_ERROR) — a signature-FILTERED lookup: is there any non-FAILED
   * FlowDiagnosis whose `errorSignature` equals THIS signature? A non-FAILED row
   * means an actual diagnosis was produced (COMPLETED) or is in flight
   * (PENDING/RUNNING). diag-3: this used to read only the SINGLE latest row (any
   * signature), so a flow alternating between two failure modes had a
   * previously-COMPLETED signature masked by an intervening diagnosis of the OTHER
   * error and re-diagnosed once cooldown elapsed. Filtering by signature fixes that
   * while bounding the scan to one row (`findOne` on the (org, flow, signature)
   * predicate). FAILED is excluded IN SQL (`status: Not(FAILED)`): the single LLM
   * attempt errored (or the boot sweep orphaned it), so no diagnosis was ever
   * produced. Matching a FAILED row would dead-end the signature permanently — one
   * transient provider blip and this flow's identical failures could never be
   * diagnosed again, with the manual button hidden by that same FAILED row. FAILED
   * instead falls through to COOLDOWN below. PENDING/RUNNING are non-FAILED and so
   * DO match: those are the in-flight winner's own row, and the in-lock re-check
   * depends on that to elect one winner (cooldownHours is @IsIn([1,6,24]), never 0,
   * but single-winner correctness must not rest on the cooldown arm).
   *
   * Gate 8 (COOLDOWN) — the latest row of ANY signature: when gate 7 is clear, the
   * single most-recent diagnosis (including a FAILED same-signature one that fell
   * through above) bounds how soon the flow may buy another. Younger than the
   * cooldown window → COOLDOWN; else `null` = clear.
   *
   * `repo` selects which pool answers the reads. The OUTER (pre-lock) check passes
   * the read replica — it is a best-effort optimization, so replica lag there only
   * costs a wasted lock acquisition, never correctness. The IN-LOCK re-check passes
   * the WRITER (`diagWrite`): the winning insert commits on the writer, so a
   * straggler that acquires the lock just after the winner committed+released MUST
   * read writer-consistent state or it would miss the winner's row and double-insert
   * (duplicate LLM call + flux-credit spend; flow_diagnoses has no @Unique backstop).
   */
  private async evaluateSameErrorOrCooldown(repo: Repository<FlowDiagnosis>, organizationId: string, flowId: string, signature: string, cooldownHours: number, nowMs: number): Promise<DiagnosisSkipReason | null> {
    // Gate 7 — has THIS signature already been (or is it being) diagnosed?
    const priorForSignature = await repo.findOne({
      where: { organizationId, flowId, errorSignature: signature, status: Not(FlowDiagnosisStatusENUM.FAILED) },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (priorForSignature) return 'SAME_ERROR';

    // Gate 8 — cooldown, keyed on the single newest diagnosis of any signature.
    const latest = await repo.findOne({
      where: { organizationId, flowId },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (!latest) return null;
    const createdMs = latest.standardFields?.createdDate ? new Date(latest.standardFields.createdDate).getTime() : 0;
    if (createdMs > nowMs - cooldownHours * 3_600_000) return 'COOLDOWN';
    return null;
  }

  /**
   * Single-winner insert. Acquires the per-(org, flow) advisory lock on a pinned
   * QueryRunner (`pg_try_advisory_lock`, non-blocking — a busy lock skips as
   * LOCK_BUSY rather than waiting), re-checks gates 7-8 inside the lock (a prior
   * winner may have inserted between the outer check and lock acquisition), then
   * writes the PENDING row via the WRITER repo and emits `diagnosis.created`.
   *
   * Per the advisory-lock deadlock-avoidance invariant (orgVault.service.ts): the
   * pinned runner is used ONLY for the two lock SQL statements; all other work
   * (the re-check read, the insert) uses the injected repos, which draw separate
   * pooled connections. The runner is always released in `finally`.
   */
  private async insertUnderLock(organizationId: string, run: FlowRun, signature: string, cooldownHours: number): Promise<{ created: FlowDiagnosis } | { skipped: DiagnosisSkipReason }> {
    const lockKey = computeAdvisoryLockKey(organizationId, `diagnose:${run.flowId}`);
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let acquired = false;
    try {
      const probe = (await runner.query('SELECT pg_try_advisory_lock($1) AS acquired', [lockKey])) as Array<{ acquired: boolean }>;
      if (!probe[0]?.acquired) {
        this.log.debug(`diagnosis lock busy for org=${organizationId} flow=${run.flowId} — skipping (LOCK_BUSY)`);
        return { skipped: 'LOCK_BUSY' };
      }
      acquired = true;

      // In-lock re-check reads the WRITER pool so it sees the winner's just-committed
      // row despite replica lag. Uses the injected repo (separate pooled connection),
      // NOT the pinned runner — that stays reserved for the two lock statements only,
      // per the orgVault deadlock-avoidance invariant.
      const dedupe = await this.evaluateSameErrorOrCooldown(this.diagWrite, organizationId, run.flowId, signature, cooldownHours, Date.now());
      if (dedupe) return { skipped: dedupe };

      const created = await this.diagWrite.save(
        this.diagWrite.create({
          organizationId,
          flowId: run.flowId,
          flowRunId: run.flowRunId,
          flowVersionId: run.flowVersionId ?? null,
          errorSignature: signature,
          status: FlowDiagnosisStatusENUM.PENDING,
        }),
      );
      this.events.emit('diagnosis.created', {
        diagnosisId: created.diagnosisId,
        organizationId,
        flowId: run.flowId,
        flowRunId: run.flowRunId,
      });
      return { created };
    } finally {
      if (acquired) {
        try {
          await runner.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        } finally {
          await runner.release();
        }
      } else {
        await runner.release();
      }
    }
  }
}
