import { Injectable, NotFoundException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type ComponentManifestDTO, type ComponentNodeData, COMPONENT_NODE_TYPE, CreateFlowDTO, Flow, type FlowGraph, FlowRowDTO, FlowSecretBinding, InputTypeENUM, UpdateFlowDTO } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { getFlowSizeLimits } from '../dto/sizeLimits';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { FlowGraphValidator } from './flowGraph.validator';

@Injectable()
export class FlowService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    private readonly dataSource: DataSource,
    private readonly validator: FlowGraphValidator,
    private readonly events: KFEventEmitterV2,
  ) {}

  async create(organizationId: string, dto: CreateFlowDTO, actorUserId: string): Promise<Flow> {
    const flow = await this.dataSource.transaction(async (em) => {
      // When creating from a template, strip SecretRef IDs that belonged to the
      // source org so they don't fail validation or persist into the new flow.
      // The user re-configures secrets after the flow is created.
      const graphData = dto.data && dto.basedOnTemplateId
        ? this.validator.sanitizeForTemplate(dto.data)
        : dto.data;

      if (graphData) {
        await this.validateGraph(graphData, organizationId, em);
      }

      const created = await em.save(Flow, {
        organizationId,
        name: dto.name,
        description: dto.description ?? null,
        icon: dto.icon ?? null,
        gradient: dto.gradient ?? null,
        data: graphData ?? {
          nodes: [],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
        isActive: true,
        basedOnTemplateId: dto.basedOnTemplateId ?? null,
      });

      if (graphData) {
        await this.rebuildBindings(em, organizationId, created.flowId, graphData);
      }

      return created;
    });

    await this.events.sendMessage('flow.created', {
      flowId: flow.flowId,
      organizationId,
      basedOnTemplateId: flow.basedOnTemplateId,
      createdBy: actorUserId,
    });

    return flow;
  }

  async findOne(organizationId: string, flowId: string): Promise<Flow> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId, organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
    return flow;
  }

  /**
   * Thin wrapper used by feature areas (e.g. AssistService) that consume
   * FlowService through a string-token injection contract. Returns a
   * minimal projection — `id` (== flowId), `data`, and the
   * `basedOnTemplateId` linkage — without surfacing the full Flow row.
   */
  async getById(organizationId: string, flowId: string): Promise<{ id: string; data: unknown; basedOnTemplateId: string | null }> {
    const flow = await this.findOne(organizationId, flowId);
    return {
      id: flow.flowId,
      data: flow.data,
      basedOnTemplateId: flow.basedOnTemplateId ?? null,
    };
  }

  /**
   * AssistService-only entry point for replacing graph data in-place. Routes
   * through the validated `update` path so size limits + secret bindings stay
   * consistent.
   */
  async updateData(organizationId: string, flowId: string, data: FlowGraph): Promise<void> {
    await this.update(organizationId, flowId, { data });
  }

  async listForOrg(organizationId: string): Promise<FlowRowDTO[]> {
    const rows = await this.flowReadRepo.find({
      where: { organizationId },
      select: {
        flowId: true,
        organizationId: true,
        name: true,
        description: true,
        icon: true,
        gradient: true,
        isActive: true,
        basedOnTemplateId: true,
        data: true,
        standardFields: {
          createdDate: true,
          updatedDate: true,
        },
      },
      order: { standardFields: { updatedDate: 'DESC' } },
    });
    return rows.map((f) => ({
      flowId: f.flowId,
      organizationId: f.organizationId,
      name: f.name,
      description: f.description,
      icon: f.icon,
      gradient: f.gradient,
      isActive: f.isActive,
      basedOnTemplateId: f.basedOnTemplateId,
      createdAt: f.standardFields?.createdDate ?? null,
      updatedAt: f.standardFields?.updatedDate ?? null,
      componentIds: extractComponentIds(f.data),
    }));
  }

  async update(organizationId: string, flowId: string, patch: UpdateFlowDTO): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);

      if (patch.name !== undefined) flow.name = patch.name;
      if (patch.isActive !== undefined) flow.isActive = patch.isActive;
      // Three-state: absent = leave alone, null = clear, string = set
      if (patch.description !== undefined) flow.description = patch.description;
      if (patch.icon !== undefined) flow.icon = patch.icon;
      if (patch.gradient !== undefined) flow.gradient = patch.gradient;

      if (patch.data !== undefined) {
        await this.validateGraph(patch.data, organizationId, em);
        flow.data = patch.data;
      }

      await em.save(Flow, flow);

      if (patch.data !== undefined) {
        await this.rebuildBindings(em, organizationId, flow.flowId, patch.data);
      }

      await this.events.sendMessage('flow.updated', {
        flowId: flow.flowId,
        organizationId,
      });
      return flow;
    });
  }

  async disable(organizationId: string, flowId: string, actorUserId: string): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, { where: { flowId, organizationId } });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      if (!flow.isActive) return flow; // idempotent: already disabled, no event
      flow.isActive = false;
      // Note: do NOT manually set standardFields modifier — there's no
      // userId column on StandardFields, only a modifiedByUser FK relation
      // that no existing service writes to. TypeORM auto-updates updatedDate.
      // Actor identity is captured in the emitted event below.
      const saved = await em.save(Flow, flow);
      await this.events.sendMessage('flow.disabled', {
        flowId: saved.flowId,
        organizationId,
        actorUserId,
      });
      return saved;
    });
  }

  async enable(organizationId: string, flowId: string, actorUserId: string): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, { where: { flowId, organizationId } });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      if (flow.isActive) return flow; // idempotent: already enabled, no event
      flow.isActive = true;
      // No manual modifier write — see disable() comment above.
      const saved = await em.save(Flow, flow);
      await this.events.sendMessage('flow.enabled', {
        flowId: saved.flowId,
        organizationId,
        actorUserId,
      });
      return saved;
    });
  }

  private async validateGraph(data: FlowGraph, organizationId: string, em: EntityManager): Promise<void> {
    this.enforceSizeLimits(data);
    const errors = await this.validator.validate(data, organizationId, em);
    if (errors.length) {
      throw new UnprocessableEntityException({
        message: 'Flow graph invalid',
        errors,
      });
    }
  }

  private enforceSizeLimits(data: FlowGraph): void {
    const limits = getFlowSizeLimits();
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

  private async rebuildBindings(em: EntityManager, organizationId: string, flowId: string, graph: FlowGraph) {
    // Both predicates are needed: flowId is the natural scope, organizationId
    // satisfies the MissingOrgFilter guard and matches the project-wide rule
    // that every tenant query carries an org predicate.
    await em.delete(FlowSecretBinding, { organizationId, flowId });
    const manifestById = new Map<string, ComponentManifestDTO>(ALL_MANIFESTS.map((m) => [m.componentId, m]));
    const rows: {
      organizationId: string;
      flowId: string;
      nodeId: string;
      secretRefId: string;
      fieldPath: string;
    }[] = [];
    for (const node of graph.nodes) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const componentId = (node.data as ComponentNodeData)?.componentId;
      if (typeof componentId !== 'string') continue;
      const manifest = manifestById.get(componentId);
      if (!manifest) continue;
      const data = (node.data ?? {}) as Record<string, unknown>;
      for (const input of manifest.inputs) {
        if (input.type !== InputTypeENUM.SECRET && input.type !== InputTypeENUM.SECRET_FILE) continue;
        const v = data[input.name];
        if (typeof v === 'string' && v.length > 0) {
          rows.push({
            organizationId,
            flowId,
            nodeId: node.id,
            secretRefId: v,
            fieldPath: `data.${input.name}`,
          });
        }
      }
    }
    if (rows.length === 0) return;
    await em.insert(FlowSecretBinding, rows);
  }
}

/** Extract unique componentId strings from a FlowGraph's nodes. */
function extractComponentIds(data: FlowGraph | null | undefined): string[] {
  if (!data?.nodes?.length) return [];
  const seen = new Set<string>();
  for (const node of data.nodes) {
    if (node.type !== COMPONENT_NODE_TYPE) continue;
    const componentId = (node.data as ComponentNodeData)?.componentId;
    if (typeof componentId === 'string' && componentId) {
      seen.add(componentId);
    }
  }
  return [...seen];
}
