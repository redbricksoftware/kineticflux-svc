import { Injectable, Logger } from '@nestjs/common';
import type { BudgetVerdictDTO, OrgBudgetConfigDTO, BudgetExceededErrorDTO } from '@kineticflux/shared-dto';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import { TokenSvcClientService, type BudgetCapCents, type ReserveBudgetResponse } from '../../token-svc/services/token-svc-client.service.js';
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
  return map[p];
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
    const ac = new AbortController();
    let v: CreditVerdictDTO | null;
    try {
      v = await this.race(this.tokenSvc.creditCheck(orgId, ac.signal), BUDGET_CHECK_TIMEOUT_MS, 'credit/check', ac);
    } catch (err) {
      this.log.warn(`credit-check failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return;
    }
    if (!v.configured || v.canProceed) return;
    // F2: token-svc's credit/check verdict carries blockedBy=BILLING for
    // SUSPENDED orgs and CANCELED orgs past currentPeriodEnd (configured
    // forced true in that case) — propagate it distinctly from an ordinary
    // CREDITS exhaustion so the client can render the billing-specific copy.
    const blocker = v.blockedBy ?? TokenBudgetBlockerENUM.CREDITS;
    throw new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: blocker,
      // credit balance surfaces via remaining.year (reuse the existing string-cents slot) — web renders the credit toast off blockedBy=CREDITS/BILLING
      remaining: { day: null, week: null, month: null, year: v.remainingCredits },
      cap: { day: null, week: null, month: null, year: v.effectiveLimitCredits },
      currency: 'CREDITS',
      message: blocker === TokenBudgetBlockerENUM.BILLING ? 'Subscription inactive — billing period ended' : 'Credit balance exhausted',
    });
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
