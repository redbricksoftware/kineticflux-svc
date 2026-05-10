import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TokenSvcClientService } from './token-svc-client.service';
import { TtlCache } from './ttl-cache';

const ORG_VERIFY_TTL_MS = 5 * 60 * 1000;

export type OutboundAuth = { mode: 'admin' } | { mode: 'org'; orgKey: string };

@Injectable()
export class OrgKeyResolverService {
  private readonly perOrgKeys: boolean;
  private verifyCache = new TtlCache<string, true>(ORG_VERIFY_TTL_MS);

  constructor(
    config: ConfigService,
    private readonly client: TokenSvcClientService,
  ) {
    this.perOrgKeys = (config.get<string>('TOKEN_SVC_USE_PER_ORG_KEYS') ?? 'false') === 'true';
  }

  async resolveOutboundAuth(_orgId: string): Promise<OutboundAuth> {
    if (!this.perOrgKeys) return { mode: 'admin' };
    throw new Error('Per-org-key mode is not implemented in v1');
  }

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

  /** Test-only — clears the verify cache so e2e suites can reset state. */
  resetCache(): void {
    this.verifyCache = new TtlCache<string, true>(ORG_VERIFY_TTL_MS);
  }
}
