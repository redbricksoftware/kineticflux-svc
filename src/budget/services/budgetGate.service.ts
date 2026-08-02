import { Injectable, Logger } from '@nestjs/common';
import type { BudgetVerdictDTO, OrgBudgetConfigDTO, BudgetExceededErrorDTO } from '@kineticflux/shared-dto';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import { TokenSvcClientService, type BudgetCapCents, type ReserveBudgetResponse, type ReserveCreditResponse } from '../../token-svc/services/token-svc-client.service.js';
import { CreditReserveBlockerENUM } from '../../token-svc/dto/credit.dto.js';
import { platformCreditsMicroForCostCents } from '../../token-svc/creditEstimate.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';

const BUDGET_CHECK_TIMEOUT_MS = 2_000;

/**
 * ASMISC-2 — outcome of a budget reservation. `reservationId` is non-null only
 * when token-svc actually held a reservation (configured org, fit under caps);
 * callers MUST pass it to `release()` on abort/failure. A fail-open reservation
 * (token-svc down/timeout) or an unconfigured org yields `reservationId: null`
 * and `warningTriggered: false` — nothing to release.
 */
export interface BudgetReservation {
  reservationId: string | null;
  warningTriggered: boolean;
}

/**
 * WS-D/R4 — outcome of a credit reservation. Mirrors {@link BudgetReservation},
 * plus `refusedBy`: token-svc's credit-reserve path can refuse for reasons that
 * are NOT the org running out of credits (a reused idempotency key, or a stalled
 * reaper). Those must not block the customer, but they must not be silent
 * either, so the refusal travels back with the null id.
 *
 * `reservationId` and `refusedBy` are never both non-null.
 */
export interface CreditReservation {
  reservationId: string | null;
  refusedBy: CreditReserveBlockerENUM | null;
}

/**
 * Result of a heartbeat/settlement round-trip. `unknown` means the call itself
 * failed — deliberately distinct from `expired`, so a degraded token-svc is
 * never mistaken for a reclaimed hold.
 */
export type CreditHeartbeatResult = 'extended' | 'expired' | 'noop' | 'unknown';
export type CreditSettlement = 'consumed' | 'expired' | 'noop' | 'unknown';

function periodLabel(p: TokenBudgetBlockerENUM): string {
  const map: Record<TokenBudgetBlockerENUM, string> = {
    [TokenBudgetBlockerENUM.DAY]: 'Daily',
    [TokenBudgetBlockerENUM.WEEK]: 'Weekly',
    [TokenBudgetBlockerENUM.MONTH]: 'Monthly',
    [TokenBudgetBlockerENUM.YEAR]: 'Yearly',
    // Flux D Task 8: cents-dimension callers (assertCanProceed/reserve) never
    // produce blockedBy=CREDITS — assertCreditsAvailable builds its own
    // BudgetExceededException message directly and does not call periodLabel.
    // This entry exists only to keep the map exhaustive against the enum.
    [TokenBudgetBlockerENUM.CREDITS]: 'Credit',
    // F2: cents-dimension callers (assertCanProceed/reserve) never produce
    // blockedBy=BILLING either — assertCreditsAvailable builds its own
    // BudgetExceededException message directly and does not call periodLabel.
    // This entry exists only to keep the map exhaustive against the enum.
    [TokenBudgetBlockerENUM.BILLING]: 'Billing',
  };
  // WS-D/R4: `p` arrives from the wire via an `as` cast, so the mapped type
  // above is a build-time guarantee about the ENUM, not about the VALUE. A
  // token-svc that grows a new blocker used to render "undefined budget cap
  // reached" here; fall back to the generic noun instead.
  return map[p] ?? 'Budget';
}

function extractCaps(cfg: OrgBudgetConfigDTO): BudgetExceededErrorDTO['cap'] {
  return {
    day: cfg.dailyCutoffCents ?? null,
    week: cfg.weeklyCutoffCents ?? null,
    month: cfg.monthlyCutoffCents ?? null,
    year: cfg.yearlyCutoffCents,
  };
}

@Injectable()
export class BudgetGate {
  private readonly log = new Logger(BudgetGate.name);

  constructor(private readonly tokenSvc: TokenSvcClientService) {}

  /**
   * Read-only budget verdict (no reservation). Use for polling/observability
   * surfaces (agent budgetCheck, internal run gate). For the check-then-use race
   * on the LLM-call path, use {@link reserve} instead — `verdict` carries no
   * atomicity guarantee (see ASMISC-2).
   */
  async verdict(orgId: string): Promise<BudgetVerdictDTO | null> {
    // svc-09-F3: pass an AbortController so race() can cancel the in-flight
    // request when the 2s timeout wins, rather than letting it run for up to
    // the full 10s axios default.
    const ac = new AbortController();
    try {
      return await this.race(this.tokenSvc.adminPost<BudgetVerdictDTO>(`/v1/admin/organizations/${orgId}/budget/check`, {}, undefined, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'budget/check', ac);
    } catch (err) {
      this.log.warn(`budget-check failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return null;
    }
  }

  /**
   * ASMISC-2 — atomically reserve `estimatedCostCents` against the org's caps
   * BEFORE an LLM call. Closes the check-then-use race: token-svc decrements
   * remaining atomically, so N concurrent callers can no longer all pass a stale
   * check and collectively overspend.
   *
   * - Configured + fits: returns a non-null `reservationId` (release on abort).
   * - Configured + does NOT fit: throws {@link BudgetExceededException}.
   * - Not configured (no caps): returns `{ reservationId: null }` — proceed.
   * - token-svc down/timeout: FAIL-OPEN — returns `{ reservationId: null }`
   *   (same posture as `verdict`; availability of the LLM path is not gated on
   *   the budget service being up). Nothing is reserved, so nothing to release.
   *
   * NOTE (integration dependency): the token-svc `POST .../budget/reserve`
   * endpoint is being built in a parallel PR. Until it ships, this method
   * fail-opens on the resulting 404/network error — production Assist is
   * unaffected, and the atomicity guarantee activates the moment token-svc
   * exposes the endpoint. No svc redeploy required for the cutover.
   */
  async reserve(orgId: string, estimatedCostCents: string): Promise<BudgetReservation> {
    let res: ReserveBudgetResponse;
    // svc-09-F3: AbortController so the losing race() branch cancels the
    // in-flight token-svc request instead of letting it run for up to 10s.
    const ac = new AbortController();
    try {
      res = await this.race(this.tokenSvc.reserveBudget(orgId, estimatedCostCents, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'budget/reserve', ac);
    } catch (err) {
      this.log.warn(`budget-reserve failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return { reservationId: null, warningTriggered: false };
    }

    if (res.configured && !res.canProceed) {
      // ASMISC-24: prefer the inline cap from the reserve response (no extra
      // round-trip); fall back to the GET /budget-config fetch only when absent.
      const cap = await this.resolveCap(orgId, res.cap);
      throw new BudgetExceededException({
        code: 'BUDGET_EXCEEDED',
        blockedBy: (res.blockedBy as TokenBudgetBlockerENUM | null) ?? TokenBudgetBlockerENUM.DAY,
        remaining: res.remaining,
        cap,
        currency: res.currency,
        message: `${periodLabel((res.blockedBy as TokenBudgetBlockerENUM | null) ?? TokenBudgetBlockerENUM.DAY)} budget cap reached`,
      });
    }

    return { reservationId: res.reservationId, warningTriggered: res.warningTriggered };
  }

  /**
   * ASMISC-2 — release a reservation (credit the amount back) when the reserved
   * LLM call was aborted/failed before usage was recorded. Fire-and-forget:
   * a failed release is a worst-case temporary over-reservation that token-svc's
   * reservation TTL reaps, so it must never surface to the user. No-ops on a null
   * id (fail-open reservation or unconfigured org — nothing was held).
   */
  async release(orgId: string, reservationId: string | null): Promise<void> {
    if (!reservationId) return;
    try {
      await this.tokenSvc.releaseBudget(orgId, reservationId);
    } catch (err) {
      this.log.warn(`budget-release failed orgId=${orgId} reservationId=${reservationId} err=${String(err)} — reservation will expire via TTL`);
    }
  }

  async assertCanProceed(orgId: string): Promise<void> {
    const v = await this.verdict(orgId);
    if (!v) return;
    if (!v.configured) return;
    if (v.canProceed) return;

    // ASMISC-24: prefer the inline cap from the verdict response — always
    // populated now that shared-dto's BudgetVerdictDTO.cap is required
    // (TOKSVC-ARCH-005); the `as` cast this used to need is gone.
    const cap = await this.resolveCap(orgId, v.cap);

    throw new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: v.blockedBy!,
      remaining: v.remaining,
      cap,
      currency: v.currency,
      message: `${periodLabel(v.blockedBy!)} budget cap reached`,
    });
  }

  /**
   * FLUX-UX-1 C2 — credit-denominated counterpart to {@link verdict}: the raw
   * read-only credit verdict, returned rather than thrown, for the surfaces that
   * report a verdict instead of enforcing one (the mid-run budget-check
   * endpoints served to the runner worker and the on-prem agent).
   *
   * Same fail-open posture as {@link verdict}: a down or slow token-svc yields
   * `null`, and the caller substitutes its own allow-verdict. Mid-run checks in
   * particular must never turn a token-svc outage into a stalled run.
   *
   * The verdict carries `boundWindow` (T2), which names WHICH window bound a
   * refusal — DAY/WEEK velocity cap vs the billing PERIOD allotment.
   */
  async creditVerdict(orgId: string): Promise<CreditVerdictDTO | null> {
    const ac = new AbortController();
    try {
      return await this.race(this.tokenSvc.creditCheck(orgId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/check', ac);
    } catch (err) {
      this.log.warn(`credit-check failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return null;
    }
  }

  /**
   * Flux D Task 8 — credit-denominated counterpart to {@link assertCanProceed}.
   * Read-only (no reservation): races `TokenSvcClientService.creditCheck`
   * against the same 2s timeout and fails open on error/timeout/unconfigured
   * org. Throws {@link BudgetExceededException} on an explicit `canProceed=false`
   * verdict from a healthy token-svc, with `blockedBy=CREDITS` for ordinary
   * credit exhaustion OR `blockedBy=BILLING` (F2) when token-svc's verdict
   * reports the org's subscription itself is inactive (SUSPENDED, or CANCELED
   * past currentPeriodEnd) — propagated as-is from `CreditVerdictDTO.blockedBy`.
   */
  async assertCreditsAvailable(orgId: string): Promise<void> {
    const v = await this.creditVerdict(orgId);
    if (!v) return;
    if (!v.configured || v.canProceed) return;
    // F2: token-svc's credit/check verdict carries blockedBy=BILLING for
    // SUSPENDED orgs and CANCELED orgs past currentPeriodEnd (configured
    // forced true in that case) — propagate it distinctly from an ordinary
    // CREDITS exhaustion so the client can render the billing-specific copy.
    throw this.creditExceeded(v.blockedBy ?? TokenBudgetBlockerENUM.CREDITS, v.remainingCredits, v.effectiveLimitCredits);
  }

  /**
   * The credit-denominated {@link BudgetExceededException}. Shared by the
   * read-only gate ({@link assertCreditsAvailable}) and the atomic hold
   * ({@link reserveCredits}) so the two can never disagree about the body web
   * renders its toast from.
   */
  private creditExceeded(blocker: TokenBudgetBlockerENUM, remainingCredits: string, effectiveLimitCredits: string): BudgetExceededException {
    return new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: blocker,
      // credit balance surfaces via remaining.year (reuse the existing string-cents slot) — web renders the credit toast off blockedBy=CREDITS/BILLING
      remaining: { day: null, week: null, month: null, year: remainingCredits },
      cap: { day: null, week: null, month: null, year: effectiveLimitCredits },
      currency: 'CREDITS',
      message: blocker === TokenBudgetBlockerENUM.BILLING ? 'Subscription inactive — billing period ended' : 'Credit balance exhausted',
    });
  }

  /**
   * WS-D/R4 — credit-denominated counterpart to {@link reserve}: atomically
   * hold `amountCreditsMicro` (MICRO-credits, integer string) against the org's
   * allotment for the current billing period, closing the check-then-act race
   * that {@link assertCreditsAvailable} cannot.
   *
   * Same fail-open posture as every other method here: a down or slow token-svc
   * yields `{ reservationId: null }` and the work proceeds unheld.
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
  async reserveCredits(orgId: string, amountCreditsMicro: string, idempotencyKey?: string): Promise<CreditReservation> {
    const ac = new AbortController();
    let res: ReserveCreditResponse;
    try {
      res = await this.race(this.tokenSvc.reserveCredits(orgId, amountCreditsMicro, idempotencyKey, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/reserve', ac);
    } catch (err) {
      this.log.warn(`credit-reserve failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return { reservationId: null, refusedBy: null };
    }

    // An unconfigured org has no allotment to hold against; a granted hold
    // carries its id. Both proceed.
    if (!res.configured || res.canProceed) return { reservationId: res.reservationId, refusedBy: null };

    return this.handleCreditRefusal(orgId, res);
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
  private handleCreditRefusal(orgId: string, res: ReserveCreditResponse): CreditReservation {
    switch (res.blockedBy) {
      case CreditReserveBlockerENUM.CREDITS:
        throw this.creditExceeded(TokenBudgetBlockerENUM.CREDITS, res.remainingCredits, res.effectiveLimitCredits);
      case CreditReserveBlockerENUM.BILLING:
        throw this.creditExceeded(TokenBudgetBlockerENUM.BILLING, res.remainingCredits, res.effectiveLimitCredits);
      case CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED:
        this.log.warn(`credit-reserve replayed orgId=${orgId} — a hold for this idempotency key has already settled; proceeding WITHOUT a hold rather than double-reserving`);
        return { reservationId: null, refusedBy: CreditReserveBlockerENUM.IDEMPOTENCY_REPLAYED };
      case CreditReserveBlockerENUM.IDEMPOTENCY_MISMATCH:
        this.log.error(`credit-reserve idempotency mismatch orgId=${orgId} — the same key was reused for a different amount; the caller's key is not unique per unit of work. Proceeding WITHOUT a hold.`);
        return { reservationId: null, refusedBy: CreditReserveBlockerENUM.IDEMPOTENCY_MISMATCH };
      case CreditReserveBlockerENUM.STALE_PERIOD:
        this.log.error(`credit-reserve stale period orgId=${orgId} — token-svc matched a hold from a previous billing period, which means its reservation reaper is not running. Proceeding WITHOUT a hold (this is our fault, not the org's).`);
        return { reservationId: null, refusedBy: CreditReserveBlockerENUM.STALE_PERIOD };
      default:
        this.log.error(`credit-reserve refused orgId=${orgId} with an unrecognised blockedBy=${String(res.blockedBy)} — treating as a credit refusal (fail-closed). Teach BudgetGate this value if token-svc added one.`);
        throw this.creditExceeded(TokenBudgetBlockerENUM.CREDITS, res.remainingCredits, res.effectiveLimitCredits);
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
   *    misconfiguration or outage, never the org's fault.
   *
   * In both cases the caller gets `{ reservationId: null, refusedBy: null }` and
   * should fall back to the read-only credit gate so the gate itself is not lost
   * along with the hold. A genuine over-allotment still throws.
   */
  async reserveCreditsForPlatformCost(orgId: string, estimatedCostCents: string, idempotencyKey?: string): Promise<CreditReservation> {
    const costCents = this.parseNonNegativeBigInt(estimatedCostCents);
    if (costCents === null || costCents === 0n) {
      this.log.debug(`credit-reserve skipped orgId=${orgId} — no usable cost estimate (${estimatedCostCents}); no hold taken`);
      return { reservationId: null, refusedBy: null };
    }

    const ac = new AbortController();
    let peg: bigint | null;
    try {
      const res = await this.race(this.tokenSvc.getCreditPeg(ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/peg', ac);
      peg = this.parseNonNegativeBigInt(res?.creditValueMicroCents);
    } catch (err) {
      this.log.warn(`credit-peg fetch failed orgId=${orgId} err=${String(err)} — no credit hold taken (fail-open)`);
      return { reservationId: null, refusedBy: null };
    }
    if (peg === null || peg === 0n) {
      this.log.error(`credit peg is missing or non-positive — cannot price a PLATFORM credit hold for orgId=${orgId}; no hold taken. token-svc will 400 the usage post for the same reason, so fix the peg.`);
      return { reservationId: null, refusedBy: null };
    }

    return this.reserveCredits(orgId, platformCreditsMicroForCostCents(costCents, peg).toString(), idempotencyKey);
  }

  /** Integer-string → bigint, or null for anything that is not a non-negative integer. */
  private parseNonNegativeBigInt(raw: string | undefined): bigint | null {
    if (!raw || !/^\d+$/.test(raw)) return null;
    return BigInt(raw);
  }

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
      this.log.warn(`credit-extend failed orgId=${orgId} reservationId=${reservationId} err=${String(err)} — hold keeps its current expiry`);
      return 'unknown';
    }
  }

  /**
   * WS-D/R4 — settle a credit hold as spent without a usage POST.
   *
   * PREFER naming the hold on the usage body (`creditReservationId`): token-svc
   * consumes it inside the same transaction that records the charge, so the hold
   * and the charge are never both counted against the allotment. This method is
   * a separate round-trip and exists for two cases — holders with no usage POST,
   * and callers that need the `expired` signal, which the usage path discards.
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
      this.log.warn(`credit-consume failed orgId=${orgId} reservationId=${reservationId} err=${String(err)}`);
      return 'unknown';
    }
  }

  /**
   * WS-D/R4 — credit counterpart to {@link release}. Fire-and-forget: a failed
   * release is a temporary over-reservation that token-svc's TTL reaps, so it
   * must never surface to the user. No-ops on a null id.
   */
  async releaseCredits(orgId: string, reservationId: string | null): Promise<void> {
    if (!reservationId) return;
    try {
      await this.tokenSvc.releaseCredits(orgId, reservationId);
    } catch (err) {
      this.log.warn(`credit-release failed orgId=${orgId} reservationId=${reservationId} err=${String(err)} — reservation will expire via TTL`);
    }
  }

  /**
   * ASMISC-24: resolve the cap for a BudgetExceededException. Prefers the
   * `inlineCap` carried on the primary verdict/reserve response (no extra
   * round-trip); falls back to GET /budget-config only when token-svc has not
   * (yet) populated it. Fail-open: a failed secondary fetch yields an all-null
   * cap rather than throwing.
   */
  private async resolveCap(orgId: string, inlineCap: BudgetCapCents | undefined): Promise<BudgetExceededErrorDTO['cap']> {
    if (inlineCap) return inlineCap;
    const cfg = await this.tokenSvc.adminGet<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`).catch(() => null);
    return cfg ? extractCaps(cfg) : { day: null, week: null, month: null, year: null };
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
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(to!);
    }
  }
}
