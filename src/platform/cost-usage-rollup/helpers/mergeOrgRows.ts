// svc/src/platform/cost-usage-rollup/helpers/mergeOrgRows.ts
import type { CrossOrgCostRowDTO, PlatformCostUsageOrgRowDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';

export interface RunnerComputeRow {
  organizationId: string;
  computeMs24h: string;
  computeMs7d: string;
}

/**
 * Outer-join token-svc spend rows with svc runner-compute rows by orgId.
 * Missing values default to '0' (counts/spend/compute) or null
 * (lastEventAt — compute-only orgs have no LLM events). Sort by
 * BigInt(spend7dCents) DESC, then organizationId ASC for deterministic
 * ordering.
 *
 * Caller is responsible for left-joining organizationName afterwards
 * (single IN-query against svc Organization) and for dropping all-zero
 * rows.
 */
export function mergeOrgRows(spend: CrossOrgCostRowDTO[], compute: RunnerComputeRow[]): PlatformCostUsageOrgRowDTO[] {
  const byId = new Map<string, PlatformCostUsageOrgRowDTO>();

  for (const s of spend) {
    byId.set(s.orgId, {
      organizationId: s.orgId,
      organizationName: null,
      spend24hCents: s.spend24hCents,
      spend7dCents: s.spend7dCents,
      eventCount7d: s.eventCount7d,
      ...(s.unknownCostEventCount24h === undefined ? {} : { unknownCostEventCount24h: s.unknownCostEventCount24h }),
      ...(s.unknownCostEventCount7d === undefined ? {} : { unknownCostEventCount7d: s.unknownCostEventCount7d }),
      computeMs24h: '0',
      computeMs7d: '0',
      lastEventAt: s.lastEventAt,
    });
  }

  for (const c of compute) {
    const existing = byId.get(c.organizationId);
    if (existing) {
      existing.computeMs24h = c.computeMs24h;
      existing.computeMs7d = c.computeMs7d;
    } else {
      byId.set(c.organizationId, {
        organizationId: c.organizationId,
        organizationName: null,
        spend24hCents: '0',
        spend7dCents: '0',
        eventCount7d: '0',
        computeMs24h: c.computeMs24h,
        computeMs7d: c.computeMs7d,
        lastEventAt: null,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aSpend = BigInt(a.spend7dCents);
    const bSpend = BigInt(b.spend7dCents);
    if (aSpend !== bSpend) return aSpend > bSpend ? -1 : 1;
    return a.organizationId.localeCompare(b.organizationId);
  });
}
