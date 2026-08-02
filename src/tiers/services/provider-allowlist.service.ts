import { BadRequestException, Injectable } from '@nestjs/common';
import type { TierCandidateDTO } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/** Empty allowlist = all providers eligible. Otherwise keep only enabled-provider candidates. */
export function filterCandidates<T extends { provider: string }>(candidates: T[], allowlist: string[]): T[] {
  if (allowlist.length === 0) return candidates;
  const enabled = new Set(allowlist);
  return candidates.filter((c) => enabled.has(c.provider));
}

/**
 * True when applying `nextAllowlist` would leave this tier with <2 distinct
 * serviceable providers — but ONLY when the tier's own unrestricted baseline
 * (its full published candidate set, ignoring any org allowlist) already
 * spans >=2 distinct providers.
 *
 * SVC-BUG-131: this used to be an absolute post-state check — a tier whose
 * candidates cover just ONE distinct provider to begin with (e.g. a
 * same-provider primary+backup pair: opus primary + haiku backup, both
 * 'anthropic') can NEVER reach 2 distinct providers under any allowlist, so
 * the old check rejected EVERY org's EVERY providerAllowlist patch platform-
 * wide, including permissive `[]` and strict tightenings that don't touch
 * that tier's already-broken coverage at all. A tier that was never
 * failover-capable is not this org edit's fault to fix, and refusing every
 * unrelated org's edit over it is not a defensible interpretation of "the
 * change would starve the tier" — nothing CAUSED the starvation here.
 *
 * Guarding on baseline >=2 makes this a change-caused delta check for the
 * tiers where the invariant is actually enforceable, while a structurally
 * sub-2 tier no longer blocks anything (fixed by making a publish-time
 * >=2-provider invariant unnecessary for THIS bug — that remains a
 * worthwhile independent hardening in token-svc, out of scope here).
 */
export function wouldStarveTier(candidates: TierCandidateDTO[], nextAllowlist: string[]): boolean {
  const baselineDistinct = new Set(candidates.map((c) => c.provider)).size;
  if (baselineDistinct < 2) return false;

  const survivors = filterCandidates(candidates, nextAllowlist);
  const distinct = new Set(survivors.map((c) => c.provider));
  return distinct.size < 2;
}

@Injectable()
export class ProviderAllowlistService {
  constructor(private readonly tokenSvc: TokenSvcClientService) {}

  /** Blocks an allowlist change that would starve ANY published tier (<2 serviceable providers). */
  async assertChangeKeepsCoverage(nextAllowlist: string[]): Promise<void> {
    // Read every published tier-version's candidates from token-svc (cacheable admin read).
    const { items: tiers } = await this.tokenSvc.adminGet<{ items: Array<{ tierKey: string; version: string; candidates: TierCandidateDTO[] }>; nextCursor: string | null }>('/v1/admin/tier-routing/published');
    for (const t of tiers) {
      if (wouldStarveTier(t.candidates, nextAllowlist)) {
        throw new BadRequestException(`disabling those providers would leave tier ${t.tierKey} ${t.version} with fewer than 2 usable providers (no failover). Keep at least 2 providers each tier can route to.`);
      }
    }
  }
}
