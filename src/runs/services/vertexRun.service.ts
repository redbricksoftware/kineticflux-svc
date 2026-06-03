import { Executor, Graph, defaultRegistry, mapFlowDataToEngineGraph, type VertexRunResult } from '@kineticflux/runner';
import { Flow, FlowVersion, uuidv7 } from '@kineticflux/shared-dto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

@Injectable()
export class VertexRunService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionReadRepo: Repository<FlowVersion>,
  ) {}

  async runVertex(organizationId: string, flowId: string, vertexId: string, inputs: object, actorUserId?: string): Promise<VertexRunResult> {
    // M15: exclude soft-deleted flows — a vertex rerun must not execute against
    // a flow the user has deleted. TypeORM auto-filters WHERE deletedDate IS NULL
    // on find() (N3: deletedDate is the @DeleteDateColumn), matching the enqueue path.
    const flow = await this.flowReadRepo.findOne({
      where: { flowId, organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${flowId}`);

    if (!flow.isActive) {
      throw new ConflictException({
        code: 'FLOW_DISABLED',
        message: `Flow ${flowId} is disabled and cannot be run.`,
      });
    }

    // Vertex rerun is editor-facing — runs against the draft graph so the
    // author tests their work-in-progress, not what's published to triggers.
    const versionId = flow.draftVersionId ?? flow.publishedVersionId;
    if (!versionId) throw new NotFoundException(`Flow ${flowId} has no version to run`);
    // SECURITY (audit 2026-05-21 svc-Vuln-2): scope FlowVersion lookup by organizationId.
    // FlowVersion is not in TENANT_SCOPED_TABLES so installMissingOrgFilterGuard does not
    // catch a missing predicate here. Same anti-pattern the org-filter-guard memo flags
    // for PK lookups on tenant-scoped tables.
    const version = await this.flowVersionReadRepo.findOne({ where: { flowVersionId: versionId, organizationId } });
    if (!version) throw new NotFoundException(`FlowVersion ${versionId} not found`);

    const graph = new Graph(mapFlowDataToEngineGraph(version.data), defaultRegistry);
    return Executor.runVertex(graph, vertexId, inputs, {
      organizationId,
      actorUserId,
      flowRunId: `vertex-rerun-${uuidv7()}`,
      signal: new AbortController().signal,
      emit: { emit: () => {} },
    });
  }
}
