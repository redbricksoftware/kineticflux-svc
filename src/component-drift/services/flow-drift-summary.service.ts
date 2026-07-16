import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';
import type { ComponentManifestDTO, OrgFlowDriftSummaryDTO, OrgFlowDriftSummaryRow } from '@kineticflux/shared-dto';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { walkDrift } from './walkDrift.js';

/** Same 200 cap the flows-list endpoint uses. Bounds the batch. */
const MAX_SUMMARY_FLOWS = 200;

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
      take: MAX_SUMMARY_FLOWS,
    });
    if (flows.length === 0) return { items: [] };

    const versionIds = [...new Set(flows.flatMap((f) => [f.publishedVersionId, f.draftVersionId]).filter((id): id is string => !!id))];
    const versions = versionIds.length
      ? await this.flowVersionRepo.find({ where: { organizationId, flowVersionId: In(versionIds) }, select: { flowVersionId: true, data: true } })
      : [];
    const graphById = new Map(versions.map((v) => [v.flowVersionId, v.data]));
    const manifestsById = new Map(this.allManifests.map((m) => [m.componentId, m]));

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
    return { items };
  }
}
