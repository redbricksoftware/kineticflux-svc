import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { type ComponentManifestDTO, type FlowComponentDriftDTO, type FlowComponentDriftReportDTO, type FlowComponentDriftRow } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE, type ComponentNodeData } from '@kineticflux/shared-dto/components/component-node.dto';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';

@Injectable()
export class ComponentDriftService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionRepo: Repository<FlowVersion>,
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    private readonly allManifests: ReadonlyArray<ComponentManifestDTO>,
  ) {}

  async computeDrift(organizationId: string, flowId: string): Promise<FlowComponentDriftDTO> {
    const flow = await this.loadFlow(organizationId, flowId);
    return this.computeDriftForVersion(organizationId, flow.publishedVersionId ?? flow.draftVersionId);
  }

  async computeReport(organizationId: string, flowId: string): Promise<FlowComponentDriftReportDTO> {
    const flow = await this.loadFlow(organizationId, flowId);
    const [draft, published] = await Promise.all([
      this.computeDriftForVersion(organizationId, flow.draftVersionId),
      this.computeDriftForVersion(organizationId, flow.publishedVersionId),
    ]);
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

    const manifestsById = new Map(this.allManifests.map((m) => [m.componentId, m]));
    const drift: FlowComponentDriftRow[] = [];

    // FlowVersion.data is already typed as FlowGraph — iterate nodes directly
    // instead of casting `node` (id/type/data) inline three times.
    for (const node of fv.data?.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      // After the COMPONENT_NODE_TYPE guard, node.data is the ComponentNodeData
      // shape (componentId/componentVersion) — same narrowing flow.service.ts uses.
      const data = node.data as ComponentNodeData;
      const live = manifestsById.get(data.componentId);
      if (!live) continue;
      const stamped = data.componentVersion ?? 1;
      if (stamped >= live.version) continue;

      const entries = live.changelog.filter((e) => e.version > stamped && e.version <= live.version).sort((a, b) => a.version - b.version);
      const hasBreaking = entries.some((e) => e.breaking);

      drift.push({
        vertexId: node.id,
        componentId: data.componentId,
        stampedVersion: stamped,
        liveVersion: live.version,
        hasBreaking,
        entries: [...entries],
      });
    }

    return { flowVersionId: fv.flowVersionId, computedAt, drift };
  }
}
