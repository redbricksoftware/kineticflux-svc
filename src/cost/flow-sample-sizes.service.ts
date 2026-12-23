// svc/src/cost/flow-sample-sizes.service.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FLOW_OUTPUTS_KIND, FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import type { CostEstimateSampleSizesDTO } from '@kineticflux/shared-dto/cost/cost-estimate.dto';

interface RunResult {
  kind?: unknown;
  outputs?: Record<string, unknown>;
}

@Injectable()
export class FlowSampleSizesService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runRepo: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult, 'read') private readonly resultRepo: Repository<FlowRunVertexResult>,
  ) {}

  async compute(orgId: string, flowId: string, flowData?: FlowGraph): Promise<CostEstimateSampleSizesDTO> {
    // `result` is select:false (H5); we read lastRun.result below, so addSelect
    // it. `getOne()` sets no limit of its own: without one, the results of all runs
    // are loaded. The order is that of ix_flow_runs_org_flow_status_enqueued. (svc-047-02)
    const lastRun = await this.runRepo
      .createQueryBuilder('run')
      .where('run.flowId = :flowId', { flowId })
      .andWhere('run.organizationId = :orgId', { orgId })
      .andWhere('run.status = :status', { status: RunStatusENUM.SUCCEEDED })
      .addSelect('run.result')
      .orderBy('run.enqueuedAt', 'DESC')
      .limit(1)
      .getOne();

    if (!lastRun) {
      return {
        sampleSizesByVertexId: {},
        sourcedFromRunId: null,
        sampleArrayLengthsByLoopVertexId: {},
      };
    }

    // W3 (PATTERN-QUERYVALIDATE): include organizationId in the where clause so
    // this query is org-scoped even though flowRunId is a FK into flow_runs.
    // FlowRunVertexResult has its own organizationId column and the
    // installMissingOrgFilterGuard would catch a missing predicate in dev/CI.
    const rows = await this.resultRepo.find({
      where: { flowRunId: lastRun.flowRunId, organizationId: orgId },
    });

    const sampleSizesByVertexId: Record<string, number> = {};
    for (const row of rows) {
      if (row.outputSummary && typeof row.outputSummary.size === 'number') {
        sampleSizesByVertexId[row.vertexId] = row.outputSummary.size;
      }
    }

    // Full per-vertex outputs live on FlowRun.result.outputs (spec §8.4 Option C).
    // Those of a FlowReturn are the outputs of the flow, by the names it gave them.
    const result = lastRun.result as RunResult | null;
    const priorOutputs = (result?.kind === FLOW_OUTPUTS_KIND ? undefined : result?.outputs) ?? {};
    // Pass parsed values directly — no stringify/parse round-trip needed.
    const priorRunOutputsByVertexId = new Map<string, unknown>();
    for (const [vertexId, output] of Object.entries(priorOutputs)) {
      if (output !== undefined) {
        priorRunOutputsByVertexId.set(vertexId, output);
      }
    }

    const sampleArrayLengthsByLoopVertexId = flowData ? this.computeArrayLengths(flowData, priorRunOutputsByVertexId) : {};

    return {
      sampleSizesByVertexId,
      sourcedFromRunId: lastRun.flowRunId,
      sampleArrayLengthsByLoopVertexId,
    };
  }

  private walkDotPath(root: unknown, path: string): unknown {
    if (!path) return root;
    let cur: unknown = root;
    for (const key of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
  }

  computeArrayLengths(flowData: FlowGraph, priorRunOutputsByVertexId: Map<string, unknown>): Record<string, number> {
    const sampleArrayLengthsByLoopVertexId: Record<string, number> = {};

    for (const node of flowData.nodes ?? []) {
      const componentId = (node.data as { componentId?: string } | null)?.componentId;
      if (componentId !== 'core.loop') continue;

      const itemsEdge = (flowData.edges ?? []).find((e) => e.target === node.id && (e.targetHandle ?? null) === 'items');
      if (!itemsEdge) continue;

      // An output is a map by handle, and the Loop gets the one it is wired to. (svc-047-03)
      const upstreamOutput = priorRunOutputsByVertexId.get(itemsEdge.source) as Record<string, unknown> | null | undefined;
      const items = upstreamOutput?.[itemsEdge.sourceHandle ?? ''];
      if (items === undefined) continue;

      const itemsPath = typeof (node.data as { itemsPath?: unknown } | null)?.itemsPath === 'string' ? (node.data as { itemsPath: string }).itemsPath : '';

      const resolved = this.walkDotPath(items, itemsPath);
      if (Array.isArray(resolved)) {
        sampleArrayLengthsByLoopVertexId[node.id] = resolved.length;
      }
    }

    return sampleArrayLengthsByLoopVertexId;
  }
}
