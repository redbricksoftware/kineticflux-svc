// svc/src/agents/services/agentAuth.service.ts
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Agent, AgentStatusENUM } from '@kineticflux/shared-dto';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as argon2 from 'argon2';
import { createHash } from 'crypto';
import * as ipaddr from 'ipaddr.js';

export type AgentContext = {
  agentId: string;
  organizationId: string;
  status: AgentStatusENUM;
  runsMaxConcurrent: number;
};

type CacheEntry = { ctx: AgentContext; allowlist: string[] | null; expiresAt: number };

const TTL_MS = parseInt(process.env.WORKER_AGENT_AUTH_CACHE_TTL_S ?? '60', 10) * 1000;

@Injectable()
export class AgentAuthService {
  private cache = new Map<string, CacheEntry>();
  private agentToCacheKey = new Map<string, string>();

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async verifyBearer(token: string, sourceIp: string): Promise<AgentContext> {
    if (!token || token.length < 32) throw new UnauthorizedException('invalid token');

    const cacheKey = createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.checkIp(cached.allowlist, sourceIp);
      return cached.ctx;
    }

    // Cross-org lookup — uses DataSource.manager directly to bypass org-filter guard.
    // This is the auth lookup: we don't know the org until we resolve the token.
    const agents = await this.ds.manager.find(Agent, {
      where: { status: AgentStatusENUM.ACTIVE },
      select: [
        'agentId', 'organizationId', 'status',
        'sessionTokenHash', 'runsMaxConcurrent', 'egressIpAllowlist',
      ],
    });

    for (const a of agents) {
      if (!a.sessionTokenHash) continue;
      let ok: boolean;
      try {
        ok = await argon2.verify(a.sessionTokenHash, token);
      } catch {
        continue;
      }
      if (!ok) continue;

      if (a.status !== AgentStatusENUM.ACTIVE) {
        throw new UnauthorizedException('agent revoked');
      }

      this.checkIp(a.egressIpAllowlist ?? null, sourceIp);

      const ctx: AgentContext = {
        agentId: a.agentId,
        organizationId: a.organizationId,
        status: a.status,
        runsMaxConcurrent: a.runsMaxConcurrent,
      };

      this.cache.set(cacheKey, {
        ctx,
        allowlist: a.egressIpAllowlist ?? null,
        expiresAt: Date.now() + TTL_MS,
      });
      this.agentToCacheKey.set(a.agentId, cacheKey);
      return ctx;
    }

    throw new UnauthorizedException('invalid token');
  }

  invalidate(agentId: string): void {
    const key = this.agentToCacheKey.get(agentId);
    if (key) {
      this.cache.delete(key);
      this.agentToCacheKey.delete(agentId);
    }
  }

  private checkIp(allowlist: string[] | null, sourceIp: string): void {
    if (!allowlist || allowlist.length === 0) return;
    const addr = ipaddr.parse(sourceIp);
    for (const cidr of allowlist) {
      try {
        const [range, bits] = ipaddr.parseCIDR(cidr);
        if (addr.kind() === range.kind() && addr.match([range, bits])) return;
      } catch {
        continue;
      }
    }
    throw new UnauthorizedException('ip not in allowlist');
  }
}
