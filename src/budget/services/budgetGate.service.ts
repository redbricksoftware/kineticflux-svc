import { Injectable, Logger } from '@nestjs/common';
import type { CreditVerdictDTO } from '@redbricksoftware/token-svc-sdk/types';
import { CreditCapWindowENUM } from '@redbricksoftware/token-svc-sdk/types';
import { TokenBudgetBlockerENUM } from '@redbricksoftware/token-svc-sdk/types';
import { TokenSvcClientService, type CreditHoldStatus, type ReserveCreditResponse } from '../../token-svc/services/token-svc-client.service.js';
import { CreditReserveBlockerENUM } from '../../token-svc/dto/credit.dto.js';
import { CreditLimitStateService } from '../../token-svc/services/creditLimitState.service.js';
import { MICRO_CREDITS_PER_CREDIT, platformCreditsMicroForCostCents } from '../../token-svc/creditEstimate.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../exceptions/budgetGateUnavailable.exception.js';

const BUDGET_CHECK_TIMEOUT_MS = 2_000;

/**
 * How long a credit verdict is used for more than one check. token-svc allows an organization 10 calls a
 * second, and runs can start faster than that: a bulk rerun of 50, a burst of webhooks (svc-974-01).
 */
const CREDIT_VERDICT_MS = 1_000;

/** The limits that end by themselves. token-svc counts by the calendar in UTC, a week from Monday. */
const VELOCITY_LIMITS: Partial<Record<CreditCapWindowENUM, { name: string; resets: string }>> = {
  [CreditCapWindowENUM.DAY]: { name: 'Daily', resets: 'at 00:00 UTC' },
  [CreditCapWindowENUM.WEEK]: { name: 'Weekly', resets: 'on Monday at 00:00 UTC' },
};

type CreditRefusal = Pick<ReserveCreditResponse, 'remainingCredits' | 'effectiveLimitCredits' | 'boundWindow'>;

/**
 * SVC-SEC-054 ruling #18 (bryced, 2026-08-03) — what this caller wants done when
 * the gate cannot reach a token-svc verdict at all.
 *
 * ── The rule for choosing ─────────────────────────────────────────────────────
 * Ask ONE question: **has billable work already started when this check runs?**
 *
 *  - No  → ADMISSION → `'deny'`. Nothing is in flight. Refusing costs a user an
 *    error toast and a retry, and it keeps the hard cutoffs real: without it, a
 *    token-svc outage is an unbounded window in which every org's credit
 *    exhaustion block and SUSPENDED-billing block are off platform-wide and
 *    spend proceeds unmetered.
 *  - Yes → MID-WORK → `'allow'`. The run is already executing and already
 *    costing money. Refusing does not save the spend — it kills work that has
 *    been paid for, and turns a billing blip into destroyed customer runs.
 *
 * ── Why this argument is REQUIRED and has NO default ─────────────────────────
 * This is the mechanism, not a style choice. A default would let a new call site
 * silently inherit whichever posture happened to be the default — which is
 * exactly how the platform-wide fail-open this ruling corrects came to exist.
 * With no default, the compiler makes every author of a new call site state
 * which class their site is in. Do not add one back; a type-level test
 * (`budgetGate.onDegraded.spec.ts`) pins this and will fail if you do.
 *
 * ── What an outage of token-svc costs ─────────────────────────────────────────
 * `'deny'` refuses, unless the credit limits of the organization are known to be off
 * (`CreditLimitStateService`): then token-svc could not have refused either. Do NOT add a
 * circuit breaker or a grace window for the others; that was considered and rejected.
 */
export type DegradedPosture = 'allow' | 'deny';

/**
 * SVC-SEC-054 — which token-svc round-trip degraded, and whether losing it
 * disabled an ENFORCEMENT decision (a spend cutoff / credit-exhaustion block /
 * SUSPENDED-billing block did not run) or only a SETTLEMENT one (a hold was
 * mis-accounted). The distinction is what makes the counter alertable: a
 * sustained enforcement fail-open rate means every org's hard cutoffs are off
 * platform-wide, while settlement drift is an accounting concern.
 */
type FailOpenOp = 'credit_check' | 'credit_reserve' | 'credit_peg' | 'credit_extend' | 'credit_consume' | 'credit_release';
const ENFORCEMENT_OPS = new Set<FailOpenOp>(['credit_check', 'credit_reserve', 'credit_peg']);

/**
 * Thrown by {@link BudgetGate['race']} when the 2s budget lands first. A named
 * type (rather than string-matching the message) is what lets the fail-open
 * counter separate `reason="timeout"` — token-svc is slow — from
 * `reason="error"` — token-svc is refusing or unreachable. Those two point at
 * different incidents, so the alert must be able to tell them apart.
 */
export class BudgetCheckTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = 'BudgetCheckTimeoutError';
  }
}

/**
 * WS-D/R4 — outcome of a credit reservation. A non-null `reservationId` is a
 * live hold the caller must settle ({@link consumeCredits} / name it on the
 * usage POST) or release ({@link releaseCredits}); a null id means proceed
 * WITHOUT a hold and fall back to the read-only credit gate.
 *
 * token-svc's credit-reserve path can refuse for reasons that are NOT the org
 * running out of credits (a reused idempotency key, or a stalled reaper). Those
 * must not block the customer, but they must not be silent either — the
 * non-silence is the warn/error log inside {@link handleCreditRefusal}, which
 * names the specific blocker. No caller branches on the reason (every one reads
 * only `reservationId`), so the reason is not carried on this type.
 */
export interface CreditReservation {
  reservationId: string | null;
}

/**
 * Result of a heartbeat/settlement round-trip. `unknown` means the call itself
 * failed — deliberately distinct from `expired`, so a degraded token-svc is
 * never mistaken for a reclaimed hold.
 */
export type CreditHeartbeatResult = 'extended' | 'expired' | 'noop' | 'unknown';

/**
 * Every value {@link CreditConsumeResponse.status} can carry, plus this class's
 * own `'unknown'`. Derived from `CreditHoldStatus` rather than re-spelled: the
 * settlement verdicts are token-svc's to define, so a new one must arrive here
 * as a compile obligation instead of silently falling outside a union that
 * happened to list the same three strings.
 *
 * `extendCredits`' union is NOT derived the same way — it shares 'expired' and
 * 'noop' by coincidence of English, not because it is the same set (it has
 * `extended` and no `consumed`), and tying them together would be a false claim.
 */
export type CreditSettlement = CreditHoldStatus | 'unknown';

@Injectable()
export class BudgetGate {
  private readonly log = new Logger(BudgetGate.name);

  /** By organization: the verdict that is on its way, or came less than CREDIT_VERDICT_MS ago. */
  private readonly verdicts = new Map<string, Promise<CreditVerdictDTO>>();

  constructor(
    private readonly tokenSvc: TokenSvcClientService,
    private readonly creditLimits: CreditLimitStateService,
  ) {}

  /**
   * SVC-SEC-054 — the single place a degradation is recorded, and (ruling #18)
   * the single place the caller's posture is applied.
   *
   * Every degradation branch in this class routes through here so the counters
   * can never drift from the log line, so a new degradation path cannot be added
   * without also being counted, and so allow-vs-deny can never be decided in two
   * places that disagree. `orgId` is deliberately in the LOG only, never a
   * metric attribute — it is unbounded cardinality.
   *
   * Returns on `'allow'` (the caller then substitutes its own allow-verdict), and on
   * `'deny'` for an organization whose credit limits are known to be off: the outage hides
   * no limit then. Otherwise `'deny'` THROWS {@link BudgetGateUnavailableException}. The throw is the
   * whole point of routing the posture through here rather than leaving it to
   * each branch: a branch cannot forget to honour it.
   *
   * Was `recordFailOpen`. Renamed because it now records both outcomes — leaving
   * the old name on a method that can fail CLOSED would be actively misleading
   * to the next reader.
   *
   * See `KFMetrics.budgetGateFailOpen` / `budgetGateFailClosed` for the alerting
   * contract and for why the two are separate instruments.
   */
  private async recordDegraded(op: FailOpenOp, orgId: string, err: unknown, onDegraded: DegradedPosture, detail = ''): Promise<void> {
    const reason = err instanceof BudgetCheckTimeoutError ? 'timeout' : 'error';
    const limitsOff = onDegraded === 'deny' && (await this.creditLimits.areOff(orgId));
    // `no_limits` does not count as a gate that failed open.
    const gate = limitsOff ? 'no_limits' : ENFORCEMENT_OPS.has(op) ? 'enforcement' : 'settlement';

    if (onDegraded === 'deny' && !limitsOff) {
      KFMetrics.budgetGateFailClosed.add(1, { op, gate, reason });
      this.log.warn(`event=budget_gate_fail_closed op=${op} gate=${gate} reason=${reason} orgId=${orgId}${detail} err=${String(err)} — refusing admission (fail-closed)`);
      throw new BudgetGateUnavailableException(op);
    }

    KFMetrics.budgetGateFailOpen.add(1, { op, gate, reason });
    this.log.warn(`event=budget_gate_fail_open op=${op} gate=${gate} reason=${reason} orgId=${orgId}${detail} err=${String(err)} — allowing (${limitsOff ? 'the credit limits are off' : 'fail-open'})`);
  }

  /**
   * FLUX-UX-1 C2 — the raw read-only credit verdict, returned rather than
   * thrown, for the surfaces that report a verdict instead of enforcing one (the
   * mid-run budget-check endpoints served to the runner worker and the on-prem
   * agent).
   *
   * On degradation the posture is the caller's ({@link DegradedPosture}):
   * `'allow'` yields `null` and the caller substitutes its own allow-verdict;
   * `'deny'` throws {@link BudgetGateUnavailableException}.
   *
   * Both surfaces that call this directly are MID-RUN and pass `'allow'` — a
   * token-svc outage must not stall a run that is already executing.
   *
   * The verdict carries `boundWindow` (T2), which names WHICH window bound a
   * refusal — DAY/WEEK velocity cap vs the billing PERIOD allotment.
   */
  async creditVerdict(orgId: string, onDegraded: DegradedPosture): Promise<CreditVerdictDTO | null> {
    if (!isTokenSvcEnabled()) return null; // nobody has credits, so nothing is refused
    try {
      return await this.recentVerdict(orgId);
    } catch (err) {
      await this.recordDegraded('credit_check', orgId, err, onDegraded);
      return null;
    }
  }

  /** A failure is shared only by those that waited for it: the next check asks again. */
  private recentVerdict(orgId: string): Promise<CreditVerdictDTO> {
    const known = this.verdicts.get(orgId);
    if (known) return known;
    const ac = new AbortController();
    const askedAt = new Date();
    const verdict = this.race(this.tokenSvc.creditCheck(orgId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/check', ac);
    this.verdicts.set(orgId, verdict);
    // For the next outage. Beside the caller, who does not wait for it.
    verdict.then(
      ({ configured }) => this.creditLimits.remember(orgId, configured, askedAt),
      () => undefined,
    );
    const forget = () => void this.verdicts.delete(orgId);
    verdict.then(() => setTimeout(forget, CREDIT_VERDICT_MS).unref(), forget);
    return verdict;
  }

  /**
   * Flux D Task 8 — the enforcing read-only gate: the only gate the enqueue path
   * runs, now that the cents dimension is retired (FLUX-UX-1 C3).
   * Read-only (no reservation): races `TokenSvcClientService.creditCheck`
   * against the same 2s timeout. Throws {@link BudgetExceededException} on an
   * explicit `canProceed=false` verdict from a healthy token-svc, with
   * `blockedBy=CREDITS` for ordinary credit exhaustion OR `blockedBy=BILLING`
   * (F2) when token-svc's verdict reports the org's subscription itself is
   * inactive (SUSPENDED, or CANCELED past currentPeriodEnd) — propagated as-is
   * from `CreditVerdictDTO.blockedBy`.
   *
   * An UNCONFIGURED org still passes: that is a healthy verdict saying there is
   * no policy to enforce, not a degradation, so `onDegraded` never applies to it.
   *
   * When token-svc cannot be reached at all, `onDegraded` decides, and with `'deny'` also
   * whether the credit limits of the organization are known to be off — and note the
   * two throws are deliberately DIFFERENT types, so no caller can accidentally
   * report a billing outage as the org's own credit exhaustion.
   */
  async assertCreditsAvailable(orgId: string, onDegraded: DegradedPosture): Promise<void> {
    const v = await this.creditVerdict(orgId, onDegraded);
    if (!v) return;
    if (!v.configured || v.canProceed) return;
    // F2: token-svc's credit/check verdict carries blockedBy=BILLING for
    // SUSPENDED orgs and CANCELED orgs past currentPeriodEnd (configured
    // forced true in that case) — propagate it distinctly from an ordinary
    // CREDITS exhaustion so the client can render the billing-specific copy.
    throw this.creditExceeded(v.blockedBy ?? TokenBudgetBlockerENUM.CREDITS, v);
  }

  /**
   * The credit-denominated {@link BudgetExceededException}. Shared by the
   * read-only gate ({@link assertCreditsAvailable}) and the atomic hold
   * ({@link reserveCredits}) so the two can never disagree about the body web
   * renders its toast from.
   */
  private creditExceeded(blocker: TokenBudgetBlockerENUM, verdict: CreditRefusal, holdMicro: bigint | null = null): BudgetExceededException {
    const { remainingCredits, effectiveLimitCredits } = verdict;
    const boundWindow = blocker === TokenBudgetBlockerENUM.CREDITS ? (verdict.boundWindow ?? null) : null;
    const limit = boundWindow === null ? undefined : VELOCITY_LIMITS[boundWindow];
    const hold = holdMicro === null ? null : ((holdMicro + MICRO_CREDITS_PER_CREDIT - 1n) / MICRO_CREDITS_PER_CREDIT).toString();
    // With credits left, "exhausted" would be wrong: only the hold does not fit. More credits help there, but not against a limit per day or week.
    const requiredCredits = !limit && Number(remainingCredits) > 0 ? hold : null;
    let message = 'Credit balance exhausted';
    if (blocker === TokenBudgetBlockerENUM.BILLING) message = 'Subscription inactive — billing period ended';
    else if (limit) message = hold ? `This sets aside up to ${hold} credits, more than is left of the ${limit.name.toLowerCase()} credit limit. It resets ${limit.resets}` : `${limit.name} credit limit reached. It resets ${limit.resets}`;
    else if (requiredCredits) message = `Not enough credits: up to ${requiredCredits} are set aside while this runs, and ${remainingCredits} are available`;
    return new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: blocker,
      // credit balance surfaces via remaining.year (reuse the existing string-cents slot) — web renders the credit toast off blockedBy=CREDITS/BILLING
      remaining: { day: null, week: null, month: null, year: remainingCredits },
      cap: { day: null, week: null, month: null, year: effectiveLimitCredits },
      currency: 'CREDITS',
      message,
      ...(boundWindow ? { boundWindow } : {}),
      ...(requiredCredits ? { requiredCredits } : {}),
    });
  }

  /**
   * WS-D/R4 — atomically
   * hold `amountCreditsMicro` (MICRO-credits, integer string) against the org's
   * allotment for the current billing period, closing the check-then-act race
   * that {@link assertCreditsAvailable} cannot.
   *
   * When token-svc cannot be reached, `onDegraded` decides: `'allow'` yields
   * `{ reservationId: null }` and the work proceeds unheld; `'deny'` throws
   * {@link BudgetGateUnavailableException}.
   *
   * That is ONLY for a degraded call. The other ways to come back without a hold
   * — an unpriceable model, a bad peg, a replayed/mismatched key, a stalled
   * reaper — come from a HEALTHY token-svc and are unaffected by `onDegraded`;
   * they still return a null id so the caller can fall back to the read-only
   * gate. See {@link handleCreditRefusal}.
   *
   * `onDegraded` sits BEFORE `idempotencyKey` because a required parameter
   * cannot follow an optional one, and required is the point (see
   * {@link DegradedPosture}). The literal union also makes the two impossible to
   * transpose: an idempotency key is not assignable to `'allow' | 'deny'`, so
   * passing a key into this slot is a compile error rather than a silent posture
   * flip.
   *
   * `idempotencyKey`, when supplied, must be unique per LOGICAL UNIT OF WORK and
   * stable across retries of it — token-svc scopes it to (orgId, key) and
   * refuses, rather than silently re-grants, when the key matches a row that has
   * already settled, belongs to an older period, or was taken for a different
   * amount. See {@link handleCreditRefusal} for what each refusal means.
   *
   * The caller owns settlement: name the returned id on the usage POST
   * (`creditReservationId` — nets inside token-svc's own transaction, preferred)
   * or call {@link consumeCredits}; on abort call {@link releaseCredits}. For
   * the duration of the work, heartbeat the hold via `CreditHoldHeartbeat` —
   * otherwise token-svc's absolute max-hold TTL reclaims it underneath you.
   */
  async reserveCredits(orgId: string, amountCreditsMicro: string, onDegraded: DegradedPosture, idempotencyKey?: string): Promise<CreditReservation> {
    if (!isTokenSvcEnabled()) return { reservationId: null };
    const ac = new AbortController();
    const askedAt = new Date();
    let res: ReserveCreditResponse;
    try {
      res = await this.race(this.tokenSvc.reserveCredits(orgId, amountCreditsMicro, idempotencyKey, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/reserve', ac);
    } catch (err) {
      await this.recordDegraded('credit_reserve', orgId, err, onDegraded);
      return { reservationId: null };
    }

    void this.creditLimits.remember(orgId, res.configured, askedAt);

    // An unconfigured org has no allotment to hold against; a granted hold
    // carries its id. Both proceed.
    if (!res.configured || res.canProceed) return { reservationId: res.reservationId };

    return this.handleCreditRefusal(orgId, res, amountCreditsMicro);
  }

  /**
   * Map a `canProceed:false` credit-reserve verdict onto svc behaviour.
   *
   * The split is between refusals that are ABOUT THE ORG's money and refusals
   * that are about our own plumbing:
   *
   *  - `CREDITS` / `BILLING` — the org genuinely may not proceed. Throw.
   *  - `IDEMPOTENCY_REPLAYED` — a hold under this key already existed and has
   *    settled, i.e. this unit of work has already had its reservation. Taking a
   *    second hold under a fresh key would let the same work be charged twice,
   *    so we deliberately do NOT retry. Proceed unheld and report it; the caller
   *    is the only layer that can tell a legitimate retry from a duplicate.
   *  - `IDEMPOTENCY_MISMATCH` — the same key was reused for a different amount.
   *    That is a defect in the CALLER's key derivation (or a non-deterministic
   *    estimate), not an org condition. Loud, non-blocking.
   *  - `STALE_PERIOD` — the matched hold belongs to a previous billing period,
   *    which only happens when token-svc's reservation reaper has stopped
   *    running. An infrastructure fault must never present as a customer's
   *    credit block. Loud, non-blocking.
   *  - anything else (including `null`) — an unrecognised refusal from a healthy
   *    token-svc. Fail CLOSED here: the values we know to be safe to ignore are
   *    enumerated above, and everything else is more likely to be a new
   *    financial guard than a new plumbing signal. Logged at ERROR so a
   *    token-svc that grows a blocker is noisy rather than quietly over-refusing.
   */
  private handleCreditRefusal(orgId: string, res: ReserveCreditResponse, amountCreditsMicro: string): CreditReservation {
    switch (res.blockedBy) {
      case CreditReserveBlockerENUM.CREDITS: {
        const amount = this.parseNonNegativeBigInt(amountCreditsMicro);
        throw this.creditExceeded(TokenBudgetBlockerENUM.CREDITS, res, amount);
      }
      case CreditReserveBlockerENUM.BILLING:
        throw this.creditExceeded(TokenBudgetBlockerENUM.BILLING, res);
      case CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED:
        this.log.warn(`credit-reserve replayed orgId=${orgId} — a hold for this idempotency key has already settled; proceeding WITHOUT a hold rather than double-reserving`);
        return { reservationId: null };
      case CreditReserveBlockerENUM.IDEMPOTENCY_MISMATCH:
        this.log.error(`credit-reserve idempotency mismatch orgId=${orgId} — the same key was reused for a different amount; the caller's key is not unique per unit of work. Proceeding WITHOUT a hold.`);
        return { reservationId: null };
      case CreditReserveBlockerENUM.STALE_PERIOD:
        this.log.error(`credit-reserve stale period orgId=${orgId} — token-svc matched a hold from a previous billing period, which means its reservation reaper is not running. Proceeding WITHOUT a hold (this is our fault, not the org's).`);
        return { reservationId: null };
      default:
        this.log.error(`credit-reserve refused orgId=${orgId} with an unrecognised blockedBy=${String(res.blockedBy)} — treating as a credit refusal (fail-closed). Teach BudgetGate this value if token-svc added one.`);
        throw this.creditExceeded(TokenBudgetBlockerENUM.CREDITS, res);
    }
  }

  /**
   * WS-D/R4b — take a credit hold for work that will be billed as
   * `ProviderSourceENUM.PLATFORM`, sized from an estimated cost in cents.
   *
   * This is the bridge callers actually want. `reserveCredits` speaks
   * micro-credits, but nothing in svc knows a credit-denominated cost: credits
   * are token-svc's unit. For PLATFORM usage — and ONLY for PLATFORM usage —
   * the conversion is knowable, because token-svc prices that arm from the
   * event's own cost at the credit peg rather than from a tier rate card. So we
   * read the peg and apply token-svc's own formula (see `creditEstimate.ts`,
   * whose spec is the contract test if that formula ever moves).
   *
   * Do NOT reach for this on the KF_TIER path: those credits come from a
   * per-tier rate card and this conversion would misprice them.
   *
   * Two ways to end up with no hold, both deliberate and both non-blocking:
   *  - the cost could not be estimated (`'0'` from an uncatalogued model, or any
   *    non-positive/unparseable value) — we do not hold against a number we do
   *    not have, matching the existing posture that an unpriceable model is not
   *    a reason to refuse work;
   *  - the peg is missing, non-positive or unreadable — that is a token-svc
   *    misconfiguration, never the org's fault.
   *
   * In both cases the caller gets `{ reservationId: null }` and
   * should fall back to the read-only credit gate so the gate itself is not lost
   * along with the hold. A genuine over-allotment still throws.
   *
   * Neither of those is a DEGRADATION — both are answers from a reachable
   * token-svc — so `onDegraded` does not apply to them and they stay
   * non-blocking under `'deny'`. It applies only to the two round-trips here
   * that can fail to answer at all: the peg fetch, and the reserve itself.
   */
  async reserveCreditsForPlatformCost(orgId: string, estimatedCostCents: string, onDegraded: DegradedPosture, idempotencyKey?: string): Promise<CreditReservation> {
    if (!isTokenSvcEnabled()) return { reservationId: null };
    const costCents = this.parseNonNegativeBigInt(estimatedCostCents);
    if (costCents === null || costCents === 0n) {
      this.log.debug(`credit-reserve skipped orgId=${orgId} — no usable cost estimate (${estimatedCostCents}); no hold taken`);
      return { reservationId: null };
    }

    const ac = new AbortController();
    let peg: bigint | null;
    try {
      const res = await this.race(this.tokenSvc.getCreditPeg(ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/peg', ac);
      peg = this.parseNonNegativeBigInt(res?.creditValueMicroCents);
    } catch (err) {
      await this.recordDegraded('credit_peg', orgId, err, onDegraded);
      return { reservationId: null };
    }
    if (peg === null || peg === 0n) {
      this.log.error(`credit peg is missing or non-positive — cannot price a PLATFORM credit hold for orgId=${orgId}; no hold taken. token-svc will 400 the usage post for the same reason, so fix the peg.`);
      return { reservationId: null };
    }

    return this.reserveCredits(orgId, platformCreditsMicroForCostCents(costCents, peg).toString(), onDegraded, idempotencyKey);
  }

  /** Integer-string → bigint, or null for anything that is not a non-negative integer. */
  private parseNonNegativeBigInt(raw: string | undefined): bigint | null {
    if (!raw || !/^\d+$/.test(raw)) return null;
    return BigInt(raw);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // SETTLEMENT — extend / consume / release.
  //
  // These take NO `onDegraded` argument, deliberately, and it is not an
  // oversight of ruling #18. The ruling's question is "has billable work already
  // started?" — for all three the answer is not merely yes but *the hold already
  // exists*: they run against a reservation that was granted, for work that is
  // in flight or already done. There is no admission left to refuse, so `'deny'`
  // would have no meaning to give them. Throwing would only convert an
  // accounting round-trip failure into a failed run, which is strictly worse
  // than the mis-accounting itself (bounded, and reaped by token-svc's TTL).
  //
  // They still route through `recordDegraded` with a hard-coded `'allow'`, so
  // they remain counted on `kf.budget_gate.fail_open_total` under
  // `gate="settlement"` exactly as before.
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * WS-D/R4 — one heartbeat tick against a live credit hold, sliding its expiry
   * forward so token-svc's absolute max-hold TTL does not reclaim it mid-work.
   * Idempotent (no key — the reservation id IS the key).
   *
   * `expired` is TERMINAL and not revivable: stop heartbeating, and treat the
   * hold as gone. `unknown` is a failed CALL, not a dead hold — keep going, the
   * next tick may land. Drive this from `CreditHoldHeartbeat`, not by hand.
   */
  async extendCredits(orgId: string, reservationId: string): Promise<CreditHeartbeatResult> {
    const ac = new AbortController();
    try {
      const res = await this.race(this.tokenSvc.extendCredits(orgId, reservationId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/extend', ac);
      return res.status;
    } catch (err) {
      await this.recordDegraded('credit_extend', orgId, err, 'allow', ` reservationId=${reservationId} (hold keeps its current expiry)`);
      return 'unknown';
    }
  }

  /**
   * WS-D/R4 — settle a credit hold as spent without a usage POST.
   *
   * PREFER naming the hold on the usage body (`creditReservationId`): token-svc
   * consumes it inside the same transaction that records the charge, so the hold
   * and the charge are never both counted against the allotment. This method is
   * a separate round-trip and now exists for ONE case — a holder with no usage
   * POST to name the hold on. It had a second — "the caller needs the `expired`
   * signal, which the usage path discards" — until token-svc `4b3e49f` put that
   * verdict on the usage response as `creditHoldStatus`, which is where every
   * settling path in svc reads it from today (`AssistUsageRecorder`,
   * `DiagnosisJobService`). No caller in svc settles this way.
   *
   * `expired` means token-svc's reaper already handed the capacity back and it
   * may ALREADY belong to another reservation. Re-gate; do not bill against it.
   */
  async consumeCredits(orgId: string, reservationId: string): Promise<CreditSettlement> {
    const ac = new AbortController();
    try {
      const res = await this.race(this.tokenSvc.consumeCredits(orgId, reservationId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/consume', ac);
      if (res.status === 'expired') {
        this.log.warn(`credit-consume found an EXPIRED hold orgId=${orgId} reservationId=${reservationId} — the capacity was reclaimed and may be re-reserved; the caller must re-gate rather than charge against it`);
      }
      return res.status;
    } catch (err) {
      await this.recordDegraded('credit_consume', orgId, err, 'allow', ` reservationId=${reservationId}`);
      return 'unknown';
    }
  }

  /**
   * WS-D/R4 — give a credit hold back. Fire-and-forget: a failed
   * release is a temporary over-reservation that token-svc's TTL reaps, so it
   * must never surface to the user. No-ops on a null id.
   *
   * svc-09-F3 (F1): capped by the same 2s `race` + AbortController as every other
   * token-svc round-trip. This is awaited in turn-completion / diagnosis-lease
   * `finally` blocks, so during exactly the token-svc incident this class exists
   * to survive, an uncapped release could block cleanup for the full axios
   * default (10s). On timeout/abort — as on any error — we still swallow and let
   * the hold lapse via its TTL, and record it on the SETTLEMENT side of the
   * degradation counters ('allow', so it never throws into the finally block).
   */
  async releaseCredits(orgId: string, reservationId: string | null): Promise<void> {
    if (!reservationId) return;
    const ac = new AbortController();
    try {
      await this.race(this.tokenSvc.releaseCredits(orgId, reservationId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/release', ac);
    } catch (err) {
      await this.recordDegraded('credit_release', orgId, err, 'allow', ` reservationId=${reservationId} (reservation will expire via TTL)`);
    }
  }

  /**
   * Race `p` against a `ms` timeout.
   *
   * svc-09-F3: when `ac` is supplied and the timeout wins, `ac.abort()` is
   * called so the underlying token-svc request is cancelled immediately rather
   * than idling for the full axios default (10s). The abort is a no-op when `p`
   * resolves first (the finally still fires, but AbortController ignores it).
   */
  private async race<T>(p: Promise<T>, ms: number, label: string, ac?: AbortController): Promise<T> {
    let to: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      to = setTimeout(() => {
        ac?.abort();
        reject(new BudgetCheckTimeoutError(label, ms));
      }, ms);
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(to!);
    }
  }
}
