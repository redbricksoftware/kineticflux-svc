import { Injectable } from '@nestjs/common';
import type { ModelCapabilityDTO, TierPublicListDTO, TierPublicViewDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { candidateCapabilityKey, fetchCapabilitiesByCandidate } from './candidate-capabilities.util.js';

/**
 * Existential aggregate across `view`'s candidates: each `supportsX` flag is
 * true iff AT LEAST ONE candidate's declared capabilities support X, and
 * `maxContextTokens` is the max across candidates. This is the same
 * existential posture `anyCandidateMeetsNeeds` (static-need-validation.service.ts)
 * applies at the publish gate — a candidate missing from
 * `capabilitiesByCandidate` (lookup failed/unknown) contributes nothing to
 * the aggregate, same "cannot prove what we couldn't resolve" rule.
 */
export function aggregateServableCapabilities(view: TierRoutingViewDTO, capabilitiesByCandidate: ReadonlyMap<string, ModelCapabilityDTO>): ModelCapabilityDTO {
  const caps = view.candidates.map((c) => capabilitiesByCandidate.get(candidateCapabilityKey(c.provider, c.modelSlug))).filter((c): c is ModelCapabilityDTO => c !== undefined);

  return {
    maxContextTokens: caps.reduce((max, c) => Math.max(max, c.maxContextTokens), 0),
    supportsToolCalling: caps.some((c) => c.supportsToolCalling),
    supportsStructuredOutput: caps.some((c) => c.supportsStructuredOutput),
    supportsStreaming: caps.some((c) => c.supportsStreaming),
    supportsVision: caps.some((c) => c.supportsVision),
  };
}

/**
 * Maps a token-svc `TierRoutingViewDTO` (the routing half — carries
 * candidates/provider identity) to the org-member-facing `TierPublicViewDTO`.
 * Built as a literal (never `...view`) so `candidates`, `status`, and
 * `capabilityFloor` cannot leak through by accident — provider/model identity
 * is disclosure-gated (opaque tier badges).
 */
function toPublicView(view: TierRoutingViewDTO, capabilitiesByCandidate: ReadonlyMap<string, ModelCapabilityDTO>): TierPublicViewDTO {
  return {
    tierKey: view.tierKey,
    version: view.version,
    servableCapabilities: aggregateServableCapabilities(view, capabilitiesByCandidate),
    slaProfile: view.slaProfile,
  };
}

/**
 * Org-facing published-tiers read (Flux B Task 18a) — backs the canvas tier
 * picker. Fetches every PUBLISHED tier-routing view from token-svc, computes
 * each one's `servableCapabilities` existential aggregate (reusing the same
 * per-candidate capability fetch `StaticNeedValidationService.validateForPublish`
 * uses — see candidate-capabilities.util.ts), and returns the disclosure-safe
 * `TierPublicListDTO`. Candidates/provider/modelSlug never cross this boundary.
 */
@Injectable()
export class TierPublicViewService {
  constructor(private readonly tokenSvc: TokenSvcClientService) {}

  async listPublished(): Promise<TierPublicListDTO> {
    const { items } = await this.tokenSvc.adminGet<{ items: TierRoutingViewDTO[]; nextCursor: string | null }>('/v1/admin/tier-routing/published');
    const capabilitiesByCandidate = await fetchCapabilitiesByCandidate(this.tokenSvc, items);
    return { items: items.map((view) => toPublicView(view, capabilitiesByCandidate)), nextCursor: null };
  }
}
