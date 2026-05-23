import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, Repository } from 'typeorm';
import { EdgeKindENUM, Flow, FlowDependencyEdge, FlowSecretBinding, NodeTypeENUM } from '@kineticflux/shared-dto';
import { EDGE_EXTRACTOR, type EdgeExtractor, type ExtractedEdge } from '../extractors/extractor.contract';

@Injectable()
export class DependencyGraphService {
  constructor(
    @InjectRepository(FlowDependencyEdge) private readonly edgeWrite: Repository<FlowDependencyEdge>,
    @InjectRepository(FlowDependencyEdge, 'read') private readonly edgeRead: Repository<FlowDependencyEdge>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(FlowSecretBinding) private readonly bindingRepo: Repository<FlowSecretBinding>,
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(EDGE_EXTRACTOR) private readonly extractors: EdgeExtractor[],
  ) {}

  async extractEdgesForFlow(flowId: string, organizationId: string): Promise<void> {
    const flow = await this.flowRead.findOne({
      where: { flowId, organizationId },
      relations: ['publishedVersion', 'draftVersion'],
    });
    if (!flow) return;
    const versionAny = (flow.publishedVersion ?? flow.draftVersion) as { flowVersionId: string } | null;
    if (!versionAny) return;
    const flowVersionId = versionAny.flowVersionId;

    const produced: ExtractedEdge[] = [];
    for (const ex of this.extractors) {
      const out = await ex.extract(
        { id: flowId, organizationId, currentVersion: versionAny as never },
        { flowSecretBindingRepo: this.bindingRepo },
      );
      produced.push(...out);
    }

    await this.dataSource.transaction(async (em: EntityManager) => {
      // Serialize concurrent re-extracts for the same flow. Two-arg form
      // (key1, key2) is required so the lock value is deterministic per flow.
      await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [flowId]);
      await em.delete(FlowDependencyEdge, { sourceId: flowId, organizationId });
      if (produced.length > 0) {
        const rows = produced.map((e) => ({
          organizationId,
          sourceType: NodeTypeENUM.FLOW,
          sourceId: flowId,
          sourceFlowVersionId: flowVersionId,
          targetType: e.targetType,
          targetId: e.targetId,
          edgeKind: e.edgeKind,
          sourceVertexId: e.sourceLocation.vertexId,
          sourceLocation: e.sourceLocation,
        }));
        await em.insert(FlowDependencyEdge, rows);
      }
    });
  }

  async findInboundEdges(params: { organizationId: string; targetType: NodeTypeENUM; targetId: string }): Promise<FlowDependencyEdge[]> {
    return this.edgeRead.find({ where: { organizationId: params.organizationId, targetType: params.targetType, targetId: params.targetId } });
  }

  async findOutboundEdges(params: { organizationId: string; sourceType: NodeTypeENUM; sourceId: string }): Promise<FlowDependencyEdge[]> {
    return this.edgeRead.find({ where: { organizationId: params.organizationId, sourceType: params.sourceType, sourceId: params.sourceId } });
  }

  async findInboundEdgesFresh(params: { organizationId: string; targetType: NodeTypeENUM; targetId: string; refreshIfOlderThanMs: number }): Promise<FlowDependencyEdge[]> {
    const first = await this.findInboundEdges(params);
    const cutoff = Date.now() - params.refreshIfOlderThanMs;
    const stale = first.filter((e) => new Date(e.computedAt).getTime() < cutoff && e.sourceType === NodeTypeENUM.FLOW);
    const staleFlowIds = Array.from(new Set(stale.map((e) => e.sourceId)));
    for (const fid of staleFlowIds) {
      await this.extractEdgesForFlow(fid, params.organizationId);
    }
    if (staleFlowIds.length === 0) return first;
    return this.findInboundEdges(params);
  }
}
