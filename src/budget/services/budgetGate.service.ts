import { Injectable, Logger } from '@nestjs/common';
import type { BudgetVerdictDTO, OrgBudgetConfigDTO, BudgetExceededErrorDTO } from '@kineticflux/shared-dto';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';

const BUDGET_CHECK_TIMEOUT_MS = 2_000;

function periodLabel(p: TokenBudgetBlockerENUM): string {
  const map: Record<TokenBudgetBlockerENUM, string> = {
    [TokenBudgetBlockerENUM.DAY]: 'Daily',
    [TokenBudgetBlockerENUM.WEEK]: 'Weekly',
    [TokenBudgetBlockerENUM.MONTH]: 'Monthly',
    [TokenBudgetBlockerENUM.YEAR]: 'Yearly',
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

  async verdict(orgId: string): Promise<BudgetVerdictDTO | null> {
    // TODO(budget-race): The check (this.verdict) and the usage increment that
    // follows in the caller happen in two separate HTTP calls with no distributed
    // lock. Under concurrent flow runs for the same org, multiple callers can
    // pass the check simultaneously and collectively exceed the budget cap before
    // any increment is recorded. token-svc should support an atomic
    // check-and-reserve endpoint; until then the race window is bounded by the
    // burst rate of concurrent runs per org (acceptable for v1 but tracked).
    try {
      return await this.race(this.tokenSvc.adminPost<BudgetVerdictDTO>(`/v1/admin/organizations/${orgId}/budget/check`, {}), BUDGET_CHECK_TIMEOUT_MS, 'budget/check');
    } catch (err) {
      this.log.warn(`budget-check failed orgId=${orgId} err=${String(err)} — allowing (fail-open)`);
      return null;
    }
  }

  async assertCanProceed(orgId: string): Promise<void> {
    const v = await this.verdict(orgId);
    if (!v) return;
    if (!v.configured) return;
    if (v.canProceed) return;

    // Cap value isn't on the verdict — fetch config so the toast can render
    // "$X used of $Y cap". Fail-open on this secondary fetch.
    const cfg = await this.tokenSvc.adminGet<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`).catch(() => null);

    throw new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: v.blockedBy!,
      remaining: v.remaining,
      cap: cfg ? extractCaps(cfg) : { day: null, week: null, month: null, year: null },
      currency: v.currency,
      message: `${periodLabel(v.blockedBy!)} budget cap reached`,
    });
  }

  private async race<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let to: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      to = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(to!);
    }
  }
}
