import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { TierOrgConfigService } from './tier-org-config.service.js';

/**
 * Per-run served-model disclosure read (Flux B Task 20). Sourced from
 * usage_events' actual-served stamps (Task 15) via token-svc. Gated in two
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
    private readonly tokenSvc: TokenSvcClientService,
  ) {}

  async getForRun(orgId: string, flowRunId: string): Promise<ServedModelDTO[]> {
    // Ownership first — a cross-org flowRunId must 404 before any disclosure
    // check or token-svc call (same idiom as RunEventsService.assertOwnership).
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

    const { items } = await this.tokenSvc.getServedModelsForRun(orgId, flowRunId);
    return items;
  }
}
