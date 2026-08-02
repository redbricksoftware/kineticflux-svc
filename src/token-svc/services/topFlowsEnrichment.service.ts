import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { FlowRun, Flow } from '@kineticflux/shared-dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/cost/topFlows.dto';
import { UsageSourceENUM } from '@kineticflux/shared-dto/enums/usageSource.enum';

export interface TokenSvcTopFlowRunsResponse {
  items: Array<{
    key: string;
    totalCostCents: string;
    eventCount: string;
    /**
     * FLUX-UX-2 credit fields. Optional because svc may be talking to a
     * token-svc that predates them; a missing field reads as zero credits,
     * which degrades to the old cents-ordered behaviour rather than throwing
     * (`BigInt(undefined)` is a TypeError).
     */
    totalCreditsMicro?: string;
    llmCreditsMicro?: string;
    flowComputeCreditsMicro?: string;
    flowComputeEventCount?: string;
  }>;
  from: string;
  to: string;
  limit: number;
  sources?: UsageSourceENUM[];
}

/** Micro-credit strings are bigint-sized; never narrow them through `Number`. */
function toBigInt(value: string | undefined): bigint {
  return value == null || value === '' ? 0n : BigInt(value);
}

@Injectable()
export class TopFlowsEnrichmentService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly flowRunRepo: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>,
  ) {}

  async enrich(orgId: string, response: TokenSvcTopFlowRunsResponse, topN: number): Promise<TopFlowsResponseDTO> {
    if (response.items.length === 0) {
      return { items: [], from: response.from, to: response.to, limit: topN, sources: response.sources };
    }

    const runIds = response.items.map((i) => i.key);

    // Org-scoped FlowRun lookup — cross-org leakage filtered at the DB layer.
    const flowRuns = await this.flowRunRepo.findBy({ flowRunId: In(runIds), organizationId: orgId });
    const flowIdByRunId = new Map<string, string>();
    for (const fr of flowRuns) flowIdByRunId.set(fr.flowRunId, fr.flowId);

    // Aggregate cost, credits & run counts per flowId using BigInt for precision.
    const aggByFlowId = new Map<string, { totalCostCents: bigint; llmCreditsMicro: bigint; flowComputeCreditsMicro: bigint; runCount: bigint }>();
    for (const item of response.items) {
      const flowId = flowIdByRunId.get(item.key);
      if (!flowId) continue; // cross-org or unknown run; skip
      const existing = aggByFlowId.get(flowId) ?? { totalCostCents: 0n, llmCreditsMicro: 0n, flowComputeCreditsMicro: 0n, runCount: 0n };
      existing.totalCostCents += BigInt(item.totalCostCents);
      existing.llmCreditsMicro += toBigInt(item.llmCreditsMicro);
      existing.flowComputeCreditsMicro += toBigInt(item.flowComputeCreditsMicro);
      existing.runCount += 1n; // count distinct flowRunIds, NOT eventCount
      aggByFlowId.set(flowId, existing);
    }

    if (aggByFlowId.size === 0) {
      return { items: [], from: response.from, to: response.to, limit: topN, sources: response.sources };
    }

    // Enrich with flow names — deleted flows are tolerated (flowName: null).
    // organizationId predicate is defense-in-depth: flowIds are already org-filtered upstream,
    // but the guard requires every tenant-scoped query to carry the predicate.
    const flows = await this.flowRepo.findBy({ flowId: In(Array.from(aggByFlowId.keys())), organizationId: orgId });
    const nameByFlowId = new Map<string, string>();
    for (const f of flows) nameByFlowId.set(f.flowId, f.name);

    // FLUX-UX-2: rank by credits, the denomination the org is billed in, with
    // cents as the tie-break. Ordering by cents would bury a flow whose runs
    // charge only flow-compute time (cents = 0, credits > 0) — the same "$0.00"
    // failure this task removes one layer down, in token-svc's SQL.
    const items = Array.from(aggByFlowId.entries())
      .map(([flowId, agg]) => ({
        flowId,
        flowName: nameByFlowId.get(flowId) ?? null,
        totalCostCents: agg.totalCostCents.toString(),
        runCount: agg.runCount.toString(),
        totalCreditsMicro: (agg.llmCreditsMicro + agg.flowComputeCreditsMicro).toString(),
        llmCreditsMicro: agg.llmCreditsMicro.toString(),
        flowComputeCreditsMicro: agg.flowComputeCreditsMicro.toString(),
      }))
      .sort((a, b) => {
        const byCredits = BigInt(b.totalCreditsMicro) - BigInt(a.totalCreditsMicro);
        if (byCredits !== 0n) return byCredits > 0n ? 1 : -1;
        const byCents = BigInt(b.totalCostCents) - BigInt(a.totalCostCents);
        return byCents > 0n ? 1 : byCents < 0n ? -1 : 0;
      })
      .slice(0, topN);

    return { items, from: response.from, to: response.to, limit: topN, sources: response.sources };
  }
}
