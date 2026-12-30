import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, FlowRunVertexResult, ModelSourceENUM } from '@kineticflux/shared-dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { TierOrgConfigService } from './tier-org-config.service.js';

/**
 * Per-run served-model disclosure read (Flux B Task 20), from the usage that is kept with the result of
 * each step. A step whose calls went to several models (a fallback in the middle, or an embedding beside
 * a chat) has no single one there and is left out. Gated in two
 * layers: TIER_MODEL_DISCLOSE is enforced at the controller/guard layer; the
 * org's model-disclosure policy toggle is enforced here. Disclosure OFF
 * returns [] (opaque) rather than an error, so the endpoint cannot be used to
 * probe whether disclosure is enabled versus a run with no served rows yet.
 */
@Injectable()
export class ServedModelService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    private readonly tierOrgConfig: TierOrgConfigService,
    @InjectRepository(FlowRunVertexResult, 'read') private readonly results: Repository<FlowRunVertexResult>,
  ) {}

  async getForRun(orgId: string, flowRunId: string): Promise<ServedModelDTO[]> {
    // Ownership first — a cross-org flowRunId must 404 before any disclosure
    // check (same idiom as RunEventsService.assertOwnership).
    const run = await this.runs.findOne({
      where: { flowRunId, organizationId: orgId },
      select: { flowRunId: true },
    });
    if (!run) {
      throw new NotFoundException('flow run not found');
    }

    const policy = await this.tierOrgConfig.getForOrg(orgId);
    if (!policy.modelDisclosure) {
      return [];
    }

    // A step in a Loop has a row for each item: each model once, in the order of its first call.
    return this.results
      .createQueryBuilder('r')
      .select('r.vertexId', 'vertexId')
      .addSelect('r.tierKey', 'tierKey')
      .addSelect('r.tierVersion', 'tierVersion')
      .addSelect('r.providerSlug', 'servedProvider')
      .addSelect('r.modelSlug', 'servedModel')
      .where('r.organizationId = :orgId AND r.flowRunId = :flowRunId AND r.providerSource = :tier', { orgId, flowRunId, tier: ModelSourceENUM.KF_TIER })
      .andWhere('r.tierKey IS NOT NULL AND r.tierVersion IS NOT NULL AND r.providerSlug IS NOT NULL AND r.modelSlug IS NOT NULL')
      .groupBy('r.vertexId')
      .addGroupBy('r.tierKey')
      .addGroupBy('r.tierVersion')
      .addGroupBy('r.providerSlug')
      .addGroupBy('r.modelSlug')
      .orderBy('MIN(r.eventSeq)', 'ASC')
      .getRawMany<ServedModelDTO>();
  }
}
