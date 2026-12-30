import { BadRequestException, Injectable } from '@nestjs/common';
import { publishedCandidates, usableCandidates } from '../tierAvailability.js';
import { TierRoutingService } from './tier-routing.service.js';

@Injectable()
export class ProviderAllowlistService {
  constructor(private readonly tiers: TierRoutingService) {}

  /**
   * Refuses a change that takes the last usable model from the latest version of a tier. Only what the
   * change itself does: a tier that the organization could not use before keeps nobody from editing the
   * list (SVC-BUG-131), and neither does an older version, which can never be taken back. One provider that
   * is left is enough, for an installation may have the key of one only.
   */
  async assertChangeKeepsCoverage(current: readonly string[], next: readonly string[]): Promise<void> {
    const seen = new Set<string>();
    const lost: string[] = [];
    for (const routing of await this.tiers.listPublished()) {
      if (seen.has(routing.tierKey)) continue;
      seen.add(routing.tierKey);
      const candidates = publishedCandidates(routing);
      if (usableCandidates(candidates, current).length > 0 && usableCandidates(candidates, next).length === 0) lost.push(`${routing.tierKey} ${routing.version}`);
    }
    if (lost.length === 0) return;
    throw new BadRequestException({
      code: 'TIER_WITHOUT_PROVIDER',
      message: `Without these providers, no model of the tier ${lost.join(', ')} can be used, and every step on it would fail. Keep one provider of each tier.`,
    });
  }
}
