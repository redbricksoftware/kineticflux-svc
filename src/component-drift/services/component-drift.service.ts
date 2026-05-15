import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import {
  type ComponentManifestDTO,
  type FlowComponentDriftDTO,
  type FlowComponentDriftRow,
} from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE, type ComponentNodeData } from '@kineticflux/shared-dto/dist/components/component-node.dto';
import { Flow } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/dist/runs/flowVersion.entity';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants';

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
    const flow = await this.flowRepo.findOne({
      where: { organizationId, flowId },
      select: ['publishedVersionId', 'draftVersionId'] as never,
    });
    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found.`);
    }

    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    const computedAt = new Date().toISOString();
    if (!versionId) {
      return { flowVersionId: null, computedAt, drift: [] };
    }

    const fv = await this.flowVersionRepo.findOne({
      where: { organizationId, flowVersionId: versionId },
      select: ['flowVersionId', 'data'] as never,
    });
    if (!fv) {
      throw new NotFoundException(`Flow version ${versionId} not found.`);
    }

    const manifestsById = new Map(this.allManifests.map((m) => [m.componentId, m]));
    const drift: FlowComponentDriftRow[] = [];

    for (const node of (fv.data as unknown as { nodes?: unknown[] })?.nodes ?? []) {
      if ((node as { type?: string }).type !== COMPONENT_NODE_TYPE) continue;
      const data = (node as { data: ComponentNodeData }).data;
      const live = manifestsById.get(data.componentId);
      if (!live) continue;
      const stamped = data.componentVersion ?? 1;
      if (stamped >= live.version) continue;

      const entries = live.changelog
        .filter((e) => e.version > stamped && e.version <= live.version)
        .sort((a, b) => a.version - b.version);
      const hasBreaking = entries.some((e) => e.breaking);

      drift.push({
        vertexId: (node as { id: string }).id,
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
