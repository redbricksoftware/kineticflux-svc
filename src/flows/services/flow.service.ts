import {
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  collectSecretRefs,
  Flow,
  FlowGraph,
  FlowSecretBinding,
  NODE_REGISTRY,
  UpdateFlowDTO,
} from '@integrationbuilder/shared-dto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { getFlowSizeLimits } from '../dto/sizeLimits';
import { IBEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { FlowGraphValidator } from './flowGraph.validator';

@Injectable()
export class FlowService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    private readonly dataSource: DataSource,
    private readonly validator: FlowGraphValidator,
    private readonly events: IBEventEmitterV2,
  ) {}

  async findOne(organizationId: string, flowId: string): Promise<Flow> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId, organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
    return flow;
  }

  async update(
    organizationId: string,
    flowId: string,
    patch: UpdateFlowDTO,
  ): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);

      if (patch.name !== undefined) flow.name = patch.name;
      if (patch.isActive !== undefined) flow.isActive = patch.isActive;

      if (patch.data !== undefined) {
        this.enforceSizeLimits(patch.data);
        const errors = await this.validator.validate(
          patch.data,
          organizationId,
          em,
        );
        if (errors.length) {
          throw new UnprocessableEntityException({
            message: 'Flow graph invalid',
            errors,
          });
        }
        flow.data = patch.data;
      }

      await em.save(Flow, flow);

      if (patch.data !== undefined) {
        await this.rebuildBindings(em, flow.flowId, patch.data);
      }

      await this.events.sendMessage('flow.updated', {
        flowId: flow.flowId,
        organizationId,
      });
      return flow;
    });
  }

  private enforceSizeLimits(data: FlowGraph): void {
    const limits = getFlowSizeLimits();
    if (data.nodes.length > limits.maxNodes) {
      throw new PayloadTooLargeException(
        `Flow exceeds FLOW_MAX_NODES (${limits.maxNodes})`,
      );
    }
    if (data.edges.length > limits.maxEdges) {
      throw new PayloadTooLargeException(
        `Flow exceeds FLOW_MAX_EDGES (${limits.maxEdges})`,
      );
    }
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    if (bytes > limits.maxDataBytes) {
      throw new PayloadTooLargeException(
        `Flow exceeds FLOW_MAX_DATA_BYTES (${limits.maxDataBytes})`,
      );
    }
  }

  private async rebuildBindings(
    em: EntityManager,
    flowId: string,
    graph: FlowGraph,
  ) {
    await em.delete(FlowSecretBinding, { flowId });
    const collected = collectSecretRefs(graph, NODE_REGISTRY);
    if (collected.length === 0) return;
    const rows = collected.map((r) => ({
      flowId,
      nodeId: r.nodeId,
      secretRefId: r.secretRefId,
      fieldPath: `data.${r.fieldName}`,
    }));
    await em.insert(FlowSecretBinding, rows);
  }
}
