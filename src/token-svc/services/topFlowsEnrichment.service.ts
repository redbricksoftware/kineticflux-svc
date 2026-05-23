import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { FlowRun, Flow } from '@kineticflux/shared-dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/dist/cost/topFlows.dto';

export interface TokenSvcTopFlowRunsResponse {
  items: Array<{ key: string; totalCostCents: string; eventCount: string }>;
  from: string;
  to: string;
  limit: number;
}

@Injectable()
export class TopFlowsEnrichmentService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly flowRunRepo: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>,
  ) {}

  async enrich(orgId: string, response: TokenSvcTopFlowRunsResponse, topN: number): Promise<TopFlowsResponseDTO> {
    if (response.items.length === 0) {
      return { items: [], from: response.from, to: response.to, limit: topN };
    }

    const runIds = response.items.map((i) => i.key);

    // Org-scoped FlowRun lookup — cross-org leakage filtered at the DB layer.
    const flowRuns = await this.flowRunRepo.findBy({ flowRunId: In(runIds), organizationId: orgId as any });
    const flowIdByRunId = new Map<string, string>();
    for (const fr of flowRuns) flowIdByRunId.set(fr.flowRunId, fr.flowId);

    // Aggregate cost & event counts per flowId using BigInt for precision.
    const aggByFlowId = new Map<string, { totalCostCents: bigint; runCount: bigint }>();
    for (const item of response.items) {
      const flowId = flowIdByRunId.get(item.key);
      if (!flowId) continue;                                                                          // cross-org or unknown run; skip
      const existing = aggByFlowId.get(flowId) ?? { totalCostCents: 0n, runCount: 0n };
      existing.totalCostCents += BigInt(item.totalCostCents);
      existing.runCount += 1n;                                                                          // count distinct flowRunIds, NOT eventCount
      aggByFlowId.set(flowId, existing);
    }

    if (aggByFlowId.size === 0) {
      return { items: [], from: response.from, to: response.to, limit: topN };
    }

    // Enrich with flow names — deleted flows are tolerated (flowName: null).
    // organizationId predicate is defense-in-depth: flowIds are already org-filtered upstream,
    // but the guard requires every tenant-scoped query to carry the predicate.
    const flows = await this.flowRepo.findBy({ flowId: In(Array.from(aggByFlowId.keys())), organizationId: orgId as any });
    const nameByFlowId = new Map<string, string>();
    for (const f of flows) nameByFlowId.set(f.flowId, f.name);

    // Sort desc by cost, take topN.
    const items = Array.from(aggByFlowId.entries())
      .map(([flowId, agg]) => ({
        flowId,
        flowName: nameByFlowId.get(flowId) ?? null,
        totalCostCents: agg.totalCostCents.toString(),
        runCount: agg.runCount.toString(),
      }))
      .sort((a, b) => {
        const diff = BigInt(b.totalCostCents) - BigInt(a.totalCostCents);
        return diff > 0n ? 1 : diff < 0n ? -1 : 0;
      })
      .slice(0, topN);

    return { items, from: response.from, to: response.to, limit: topN };
  }
}
