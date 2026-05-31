import { Injectable, NotFoundException } from '@nestjs/common';
import { TokenSvcClientService } from './token-svc-client.service.js';
import { TtlCache } from './ttl-cache.js';

const ORG_VERIFY_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class OrgKeyResolverService {
  private verifyCache = new TtlCache<string, true>(ORG_VERIFY_TTL_MS);

  constructor(private readonly client: TokenSvcClientService) {}

  async verifyOrgKnown(orgId: string): Promise<boolean> {
    if (this.verifyCache.get(orgId)) return true;
    try {
      await this.client.adminGet(`/v1/admin/organizations/${orgId}`);
      this.verifyCache.set(orgId, true);
      return true;
    } catch (err) {
      if (err instanceof NotFoundException) return false;
      throw err;
    }
  }

  /**
   * Clear the org-known verification cache. Used by e2e tests to isolate
   * cache state between cases (so a `verifyOrgKnown` result cached in one
   * test does not skip the admin lookup in the next). Restored after it was
   * over-eagerly removed in dca55ad — the `verifyCache` it resets is still live.
   */
  resetCache(): void {
    this.verifyCache = new TtlCache<string, true>(ORG_VERIFY_TTL_MS);
  }
}
