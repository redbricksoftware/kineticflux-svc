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
}
