// svc/src/platform/cost-usage-rollup/services/costUsageSnapshot.service.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import type { PlatformCostUsageKpiDTO, PlatformCostUsageOrgRowDTO, PlatformCostUsageSnapshotDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';
import { mergeOrgRows } from '../helpers/mergeOrgRows.js';
import { TokenSvcSpendProbe } from '../probes/tokenSvcSpend.probe.js';
import { RunnerComputeProbe } from '../probes/runnerCompute.probe.js';

const TOP_N = 10;

/** Usage of models without a price is no spend, and yet it was there. (D100) */
const hasUnknownCost = (count: string | undefined): boolean => BigInt(count ?? '0') > 0n;

@Injectable()
export class CostUsageSnapshotService {
  constructor(
    private readonly spend: TokenSvcSpendProbe,
    private readonly compute: RunnerComputeProbe,
    @InjectRepository(Organization, 'read')
    private readonly orgRepo: Repository<Organization>,
  ) {}

  async build(): Promise<PlatformCostUsageSnapshotDTO> {
    const [spendRows, computeRows] = await Promise.all([this.spend.probe(), this.compute.probe()]);

    const merged = mergeOrgRows(spendRows, computeRows);

    const orgIds = merged.map((r) => r.organizationId);
    const nameMap = await this.loadOrgNames(orgIds);
    for (const r of merged) {
      r.organizationName = nameMap.get(r.organizationId) ?? null;
    }

    const filtered = merged.filter((r) => r.spend7dCents !== '0' || r.computeMs7d !== '0' || hasUnknownCost(r.unknownCostEventCount7d));

    const kpi = this.deriveKpi(filtered);

    return {
      kpi,
      orgs: filtered,
      topSpenders: filtered.slice(0, TOP_N),
      snapshotAt: new Date().toISOString(),
    };
  }

  private async loadOrgNames(orgIds: string[]): Promise<Map<string, string>> {
    if (orgIds.length === 0) return new Map();
    const orgs = await withPlatformContext({ actorUserId: '__cost_usage_rollup__', actorRole: 'PLATFORM_ADMIN' }, async () =>
      this.orgRepo.find({
        where: { organizationId: In(orgIds) },
        select: { organizationId: true, name: true },
      }),
    );
    return new Map(orgs.map((o) => [o.organizationId, o.name]));
  }

  private deriveKpi(rows: PlatformCostUsageOrgRowDTO[]): PlatformCostUsageKpiDTO {
    let totalSpend = 0n;
    let totalCompute = 0n;
    let active = 0;
    for (const r of rows) {
      const s24 = BigInt(r.spend24hCents);
      const c24 = BigInt(r.computeMs24h);
      totalSpend += s24;
      totalCompute += c24;
      if (s24 > 0n || c24 > 0n || hasUnknownCost(r.unknownCostEventCount24h)) active++;
    }
    return {
      totalSpend24hCents: totalSpend.toString(),
      totalComputeMs24h: totalCompute.toString(),
      activeOrgs24h: active,
    };
  }
}
