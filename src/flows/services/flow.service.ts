import {
  BadRequestException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  collectSecretRefs,
  Flow,
  FlowSecretBinding,
  NODE_REGISTRY,
  UpdateFlowDTO,
} from '@integrationbuilder/shared-dto';
import type { FlowGraph } from '@integrationbuilder/shared-dto/dist/runs/flow.entity';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { DEFAULT_FLOW_SIZE_LIMITS } from '../dto/sizeLimits';
import { FlowGraphValidator } from './flowGraph.validator';

@Injectable()
export class FlowService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(Flow) private readonly flowRepo: Repository<Flow>,
    private readonly dataSource: DataSource,
    private readonly validator: FlowGraphValidator,
  ) {}

  async findOne(organizationId: string, flowId: string): Promise<Flow> {
    const flow = await this.flowReadRepo.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
    return flow;
  }

  async update(
    organizationId: string,
    flowId: string,
    patch: UpdateFlowDTO,
  ): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, { where: { flowId, organizationId } });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);

      if (patch.name !== undefined) flow.name = patch.name;
      if (patch.isActive !== undefined) flow.isActive = patch.isActive;

      if (patch.data !== undefined) {
        this.enforceSizeLimits(patch.data);
        const errors = await this.validator.validate(patch.data, organizationId, em);
        if (errors.length) {
          throw new UnprocessableEntityException({ message: 'Flow graph invalid', errors });
        }
        flow.data = patch.data;
      }

      await em.save(Flow, flow);

      if (patch.data !== undefined) {
        await this.rebuildBindings(em, flow.flowId, patch.data);
      }

      return flow;
    });
  }

  private enforceSizeLimits(data: FlowGraph): void {
    const limits = DEFAULT_FLOW_SIZE_LIMITS;
    if (data.nodes.length > limits.maxNodes) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_NODES (${limits.maxNodes})`);
    }
    if (data.edges.length > limits.maxEdges) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_EDGES (${limits.maxEdges})`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    if (bytes > limits.maxDataBytes) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_DATA_BYTES (${limits.maxDataBytes})`);
    }
  }

  private async rebuildBindings(em: EntityManager, flowId: string, graph: FlowGraph) {
    await em.delete(FlowSecretBinding, { flowId });
    const collected = collectSecretRefs(graph, NODE_REGISTRY);
    if (collected.length === 0) return;
    const rows = collected.map(r => ({
      flowId,
      nodeId: r.nodeId,
      secretRefId: r.secretRefId,
      fieldPath: `data.${r.fieldName}`,
    }));
    await em.insert(FlowSecretBinding, rows);
  }
}
