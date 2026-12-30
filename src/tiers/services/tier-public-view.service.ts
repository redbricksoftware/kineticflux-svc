import { Injectable } from '@nestjs/common';
import type { ModelCapabilityDTO, TierPublicListDTO } from '@kineticflux/shared-dto/tiers/index';
import { type PublishedCandidate, publishedCandidates, usableCandidates } from '../tierAvailability.js';
import { TierOrgConfigService } from './tier-org-config.service.js';
import { TierRoutingService } from './tier-routing.service.js';

/** What at least one of the candidates can do, as at run time and when a flow is published. */
export function aggregateServableCapabilities(candidates: readonly PublishedCandidate[]): ModelCapabilityDTO {
  const caps = candidates.map(({ capabilities }) => capabilities);
  return {
    maxContextTokens: caps.reduce((max, c) => Math.max(max, c.maxContextTokens), 0),
    supportsToolCalling: caps.some((c) => c.supportsToolCalling),
    supportsStructuredOutput: caps.some((c) => c.supportsStructuredOutput),
    supportsStreaming: caps.some((c) => c.supportsStreaming),
    supportsVision: caps.some((c) => c.supportsVision),
  };
}

/** The published tiers for the editor. Which providers and models are behind them is not said here: that is up to the disclosure policy. */
@Injectable()
export class TierPublicViewService {
  constructor(
    private readonly tiers: TierRoutingService,
    private readonly orgConfig: TierOrgConfigService,
  ) {}

  /** The latest version of a tier comes first. */
  async listPublished(organizationId: string): Promise<TierPublicListDTO> {
    const { providerAllowlist } = await this.orgConfig.getForOrg(organizationId);
    const routings = await this.tiers.listPublished();
    return {
      items: routings.map((routing) => {
        const all = publishedCandidates(routing);
        const usable = usableCandidates(all, providerAllowlist);
        // Named one by one, so that no candidate gets out by accident.
        return {
          tierKey: routing.tierKey,
          version: routing.version,
          usable: usable.length > 0,
          servableCapabilities: aggregateServableCapabilities(usable.length > 0 ? usable : all),
          slaProfile: routing.slaProfile,
        };
      }),
      nextCursor: null,
    };
  }
}
