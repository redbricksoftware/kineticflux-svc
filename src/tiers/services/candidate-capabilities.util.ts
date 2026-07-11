import type { ModelCapabilityDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/** `capabilitiesByCandidate` lookup key — provider + modelSlug, matching the pair `TokenSvcClientService.resolveModelCapabilities` is called with. */
export function candidateCapabilityKey(provider: string, modelSlug: string): string {
  return `${provider}::${modelSlug}`;
}

/** Every distinct (provider, modelSlug) pair across every candidate of every view in `views`. */
export function collectDistinctCandidates(views: readonly TierRoutingViewDTO[]): Array<{ provider: string; modelSlug: string }> {
  const seen = new Set<string>();
  const out: Array<{ provider: string; modelSlug: string }> = [];
  for (const view of views) {
    for (const c of view.candidates) {
      const key = candidateCapabilityKey(c.provider, c.modelSlug);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ provider: c.provider, modelSlug: c.modelSlug });
    }
  }
  return out;
}

/**
 * Fetches the declared capabilities of every distinct (provider, modelSlug)
 * candidate across `views` — one `resolveModelCapabilities` call per distinct
 * pair, mirroring `TierResolutionService.resolveTier`'s own per-candidate
 * read — and returns them keyed by `candidateCapabilityKey`. Extracted from
 * `StaticNeedValidationService.validateForPublish` (Task 16) so this
 * fetch-and-key sequence has exactly one implementation; `TierPublicViewService`
 * (Task 18a) reuses it for the org-facing servableCapabilities aggregate.
 */
export async function fetchCapabilitiesByCandidate(tokenSvc: Pick<TokenSvcClientService, 'resolveModelCapabilities'>, views: readonly TierRoutingViewDTO[]): Promise<ReadonlyMap<string, ModelCapabilityDTO>> {
  const candidates = collectDistinctCandidates(views);
  const capabilities = await Promise.all(candidates.map((c) => tokenSvc.resolveModelCapabilities(c.provider, c.modelSlug)));
  return new Map(candidates.map((c, i) => [candidateCapabilityKey(c.provider, c.modelSlug), capabilities[i]]));
}
