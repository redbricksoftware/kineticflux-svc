import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';
import type { ComponentManifestDTO, OrgFlowDriftSummaryDTO, OrgFlowDriftSummaryRow } from '@kineticflux/shared-dto';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { walkDrift } from './walkDrift.js';

/** So many flows have their graphs in memory at once. */
const BATCH_FLOWS = 100;

@Injectable()
export class FlowDriftSummaryService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly flowVersionRepo: Repository<FlowVersion>,
    @Inject(COMPONENT_MANIFESTS_TOKEN) private readonly allManifests: ReadonlyArray<ComponentManifestDTO>,
  ) {}

  async summarizeOrg(organizationId: string): Promise<OrgFlowDriftSummaryDTO> {
    const flows = await this.flowRepo.find({
      where: { organizationId },
      select: { flowId: true, publishedVersionId: true, draftVersionId: true, standardFields: { updatedDate: true } },
      order: { standardFields: { updatedDate: 'DESC' } },
    });
    const manifestsById = new Map(this.allManifests.map((m) => [m.componentId, m]));
    const items: OrgFlowDriftSummaryRow[] = [];
    for (let i = 0; i < flows.length; i += BATCH_FLOWS) items.push(...(await this.summarize(organizationId, flows.slice(i, i + BATCH_FLOWS), manifestsById)));
    return { items };
  }

  private async summarize(organizationId: string, flows: Flow[], manifestsById: Map<string, ComponentManifestDTO>): Promise<OrgFlowDriftSummaryRow[]> {
    const versionIds = [...new Set(flows.flatMap((f) => [f.publishedVersionId, f.draftVersionId]).filter((id): id is string => !!id))];
    const versions = versionIds.length ? await this.flowVersionRepo.find({ where: { organizationId, flowVersionId: In(versionIds) }, select: { flowVersionId: true, data: true } }) : [];
    const graphById = new Map(versions.map((v) => [v.flowVersionId, v.data]));

    const items: OrgFlowDriftSummaryRow[] = [];
    for (const f of flows) {
      const draftDrift = f.draftVersionId ? walkDrift(graphById.get(f.draftVersionId), manifestsById) : [];
      const publishedDrift = f.publishedVersionId ? walkDrift(graphById.get(f.publishedVersionId), manifestsById) : [];
      if (draftDrift.length === 0 && publishedDrift.length === 0) continue;
      items.push({
        flowId: f.flowId,
        draftCount: draftDrift.length,
        publishedCount: publishedDrift.length,
        publishedBreaking: publishedDrift.some((r) => r.hasBreaking),
      });
    }
    return items;
  }
}
