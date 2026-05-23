import { Injectable, Logger } from '@nestjs/common';
import type { BudgetVerdictDTO, OrgBudgetConfigDTO, BudgetExceededErrorDTO } from '@kineticflux/shared-dto';
import type { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/dist/shared/enums/tokenBudgetBlocker.enum';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception';

const BUDGET_CHECK_TIMEOUT_MS = 2_000;

/**
 * token-svc returns `configured` on the verdict but shared-dto BudgetVerdictDTO
 * doesn't include it yet (Task 1 only added the svc-side DTO). Cast to this
 * extended interface to read it.
 */
interface BudgetVerdictWithConfigured extends BudgetVerdictDTO {
  configured: boolean;
}

function periodLabel(p: TokenBudgetBlockerENUM): string {
  const map: Record<string, string> = { DAY: 'Daily', WEEK: 'Weekly', MONTH: 'Monthly', YEAR: 'Yearly' };
  return map[p] ?? p;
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

  async assertCanProceed(orgId: string): Promise<void> {
    let verdict: BudgetVerdictWithConfigured;
    try {
      verdict = await this.race(
        this.tokenSvc.adminPost<BudgetVerdictWithConfigured>(
          `/v1/admin/organizations/${orgId}/budget/check`,
          {},
        ),
        BUDGET_CHECK_TIMEOUT_MS,
        'budget/check',
      );
    } catch (err) {
      this.log.warn(`budget-check failed orgId=${orgId} err=${String(err)} — allowing run (fail-open)`);
      return;
    }

    if (!verdict.configured) return;
    if (verdict.canProceed) return;

    // Cap value isn't on the verdict — fetch config so the toast can render
    // "$X used of $Y cap". Fail-open on this secondary fetch.
    const cfg = await this.tokenSvc
      .adminGet<OrgBudgetConfigDTO>(`/v1/admin/organizations/${orgId}/budget-config`)
      .catch(() => null);

    throw new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: verdict.blockedBy!,
      remaining: verdict.remaining,
      cap: cfg ? extractCaps(cfg) : { day: null, week: null, month: null, year: null },
      currency: verdict.currency,
      message: `${periodLabel(verdict.blockedBy!)} budget cap reached`,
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
