import { BadRequestException, Injectable } from '@nestjs/common';
import type { TierCandidateDTO } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/** Empty allowlist = all providers eligible. Otherwise keep only enabled-provider candidates. */
export function filterCandidates<T extends { provider: string }>(candidates: T[], allowlist: string[]): T[] {
  if (allowlist.length === 0) return candidates;
  const enabled = new Set(allowlist);
  return candidates.filter((c) => enabled.has(c.provider));
}

/** True when applying `nextAllowlist` would leave this tier with <2 distinct serviceable providers. */
export function wouldStarveTier(candidates: TierCandidateDTO[], nextAllowlist: string[]): boolean {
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
