import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { type ComponentManifestDTO, type FlowComponentDriftDTO, type FlowComponentDriftReportDTO, type FlowComponentDriftRow } from '@kineticflux/shared-dto';
import { Flow, type FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { walkDrift } from './walkDrift.js';

@Injectable()
export class ComponentDriftService {
  private readonly manifestsById: Map<string, ComponentManifestDTO>;

  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionRepo: Repository<FlowVersion>,
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    allManifests: ReadonlyArray<ComponentManifestDTO>,
  ) {
    this.manifestsById = new Map(allManifests.map((m) => [m.componentId, m]));
  }

  async computeDrift(organizationId: string, flowId: string): Promise<FlowComponentDriftDTO> {
    const flow = await this.loadFlow(organizationId, flowId);
    return this.computeDriftForVersion(organizationId, flow.publishedVersionId ?? flow.draftVersionId);
  }

  async computeReport(organizationId: string, flowId: string): Promise<FlowComponentDriftReportDTO> {
    const flow = await this.loadFlow(organizationId, flowId);
    const [draft, published] = await Promise.all([this.computeDriftForVersion(organizationId, flow.draftVersionId), this.computeDriftForVersion(organizationId, flow.publishedVersionId)]);
    return { draft, published };
  }

  private async loadFlow(organizationId: string, flowId: string): Promise<{ publishedVersionId: string | null; draftVersionId: string | null }> {
    const flow = await this.flowRepo.findOne({
      where: { organizationId, flowId },
      select: { publishedVersionId: true, draftVersionId: true },
    });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found.`);
    return flow;
  }

  private async computeDriftForVersion(organizationId: string, versionId: string | null | undefined): Promise<FlowComponentDriftDTO> {
    const computedAt = new Date().toISOString();
    if (!versionId) return { flowVersionId: null, computedAt, drift: [] };

    const fv = await this.flowVersionRepo.findOne({
      where: { organizationId, flowVersionId: versionId },
      select: { flowVersionId: true, data: true },
    });
    if (!fv) throw new NotFoundException(`Flow version ${versionId} not found.`);

    return { flowVersionId: fv.flowVersionId, computedAt, drift: this.driftOf(fv.data) };
  }

  /** For a caller that has the graph already. */
  driftOf(graph: FlowGraph): FlowComponentDriftRow[] {
    return walkDrift(graph, this.manifestsById);
  }
}
