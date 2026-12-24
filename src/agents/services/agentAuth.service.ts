// svc/src/agents/services/agentAuth.service.ts
import { Injectable, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { Agent, AgentStatusENUM, Organization } from '@kineticflux/shared-dto';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as argon2 from 'argon2';
import { createHash, createHmac } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Non-secret lookup index for a bearer token (H12 / MIG-5).
 *
 * Produces a deterministic, keyed HMAC of the token so the auth path can find
 * the matching agent row by an indexed equality predicate
 * (`agents.tokenLookupKey`) instead of an O(N) argon2 scan over every active
 * agent. The HMAC key (`AGENT_TOKEN_LOOKUP_SECRET`) keeps the index from being
 * a plain unsalted hash an attacker could pre-compute, while remaining
 * non-reversible and carrying no per-token secret material at rest. This is NOT
 * a substitute for `sessionTokenHash` (the argon2 verifier) — it only narrows
 * the candidate set to a single row before the real verify.
 *
 * Both token issuance (agents.service) and the auth path (verifyBearer) MUST
 * derive the key the same way, so this is exported and used by both.
 */
export function deriveLookupKey(token: string): string {
  // ASMISC-17: require AGENT_TOKEN_LOOKUP_SECRET to be set INDEPENDENTLY. The
  // previous `?? JWT_ACCESS_SECRET` fallback reused the JWT signing key for a
  // separate HMAC purpose (cross-domain key reuse) and coupled agent-token
  // rotation to JWT-secret rotation. In a deployed environment (production or
  // staging) the var is mandatory — throw if absent.
  //
  // Fall back to a fixed local default ONLY when NODE_ENV is explicitly,
  // normalized 'development' or 'test' (isDeployedEnv()'s fail-safe allowlist,
  // SVC-SEC-009). An UNSET NODE_ENV counts as DEPLOYED and throws here — it is
  // NOT treated as dev. Local dev is unaffected: `.env`/`.env.example` ship
  // `NODE_ENV=development` on line 1, so a real dev boot always has it set.
  let key = process.env.AGENT_TOKEN_LOOKUP_SECRET;
  if (!key) {
    // SVC-SEC-030 (ties M1): was an inline `NODE_ENV === 'production' || NODE_ENV
    // === 'staging'` duplicate of the exact isDeployedEnv() fail-open pattern
    // fixed under SVC-SEC-009 (no trim/lowercase — a misspelled/unset NODE_ENV
    // silently fell back to the dev secret). Reuse the shared, fail-safe helper.
    if (isDeployedEnv()) {
      throw new Error('AGENT_TOKEN_LOOKUP_SECRET must be set in deployed environments — do not reuse JWT_ACCESS_SECRET');
    }
    key = 'dev-agent-token-lookup-secret';
  }
  return createHmac('sha256', key).update(token).digest('hex');
}

export type AgentContext = {
  agentId: string;
  organizationId: string;
  status: AgentStatusENUM;
  runsMaxConcurrent: number;
};

type CacheEntry = { ctx: AgentContext; allowlist: string[] | null; expiresAt: number; agentId: string };

// Number(env)-fail-open sweep: `parseInt(env ?? default, 10)` fails OPEN — a
// typo yields NaN, and `Date.now() + NaN` / `setInterval(fn, NaN)` silently
// degrade the auth-cache TTL/sweep cadence rather than surfacing the mistake.
// Refuse to boot on a malformed operator-set value instead.
const TTL_MS = requirePosIntEnv('WORKER_AGENT_AUTH_CACHE_TTL_S', process.env.WORKER_AGENT_AUTH_CACHE_TTL_S, 60) * 1000;

@Injectable()
export class AgentAuthService implements OnModuleInit, OnModuleDestroy {
  private cache = new Map<string, CacheEntry>();
  private agentToCacheKey = new Map<string, string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  /** Counts the calls of {@link invalidate}. */
  private invalidations = 0;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  onModuleInit(): void {
    // ASMISC-5: evict expired entries on a TTL-cadence sweep so the maps can't
    // grow unbounded under agent/key churn (a rotated token leaves a stale
    // entry that `invalidate` is never called for). `.unref()` so the interval
    // never holds the process (or a test runner) open.
    this.sweepTimer = setInterval(() => this.sweepExpired(), TTL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * ASMISC-5: delete every cache entry whose TTL has lapsed, cascading each
   * delete into `agentToCacheKey` via the agentId stored on the entry. Public
   * for direct unit testing (the interval just calls it on a cadence).
   */
  sweepExpired(now: number = Date.now()): void {
    for (const [cacheKey, entry] of this.cache) {
      if (entry.expiresAt <= now) {
        this.cache.delete(cacheKey);
        // Only drop the reverse mapping if it still points at THIS cacheKey — a
        // re-auth between sweeps may have remapped the agent to a newer key.
        if (this.agentToCacheKey.get(entry.agentId) === cacheKey) {
          this.agentToCacheKey.delete(entry.agentId);
        }
      }
    }
  }

  async verifyBearer(token: string, sourceIp: string, options?: { bypassCache?: boolean }): Promise<AgentContext> {
    if (!token || token.length < 32) throw new UnauthorizedException('invalid token');

    const cacheKey = createHash('sha256').update(token).digest('hex');
    if (!options?.bypassCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        this.checkIp(cached.allowlist, sourceIp);
        return cached.ctx;
      }
    }

    const evictCacheKey = (): void => {
      const existing = this.cache.get(cacheKey);
      if (existing) {
        this.cache.delete(cacheKey);
        if (this.agentToCacheKey.get(existing.agentId) === cacheKey) {
          this.agentToCacheKey.delete(existing.agentId);
        }
      }
    };

    // Cross-org lookup — uses DataSource.manager directly to bypass org-filter guard.
    // This is the auth lookup: we don't know the org until we resolve the token.
    //
    // H12: narrow to a single candidate by the indexed tokenLookupKey equality
    // predicate (partial index `ix_agents_token_lookup WHERE status = 'ACTIVE'`)
    // instead of scanning every active agent and running argon2.verify against
    // each row. The lookup key is a keyed HMAC of the bearer token, deterministic
    // across issuance and verification. We then argon2-verify exactly once, so a
    // bogus token costs one (or zero) argon2 verifications, not O(N).
    const lookupKey = deriveLookupKey(token);
    const { invalidations } = this;

    const a = await this.ds.manager.findOne(Agent, {
      where: { status: AgentStatusENUM.ACTIVE, tokenLookupKey: lookupKey },
      select: {
        agentId: true,
        organizationId: true,
        status: true,
        sessionTokenHash: true,
        runsMaxConcurrent: true,
        egressIpAllowlist: true,
      },
    });

    if (!a || !a.sessionTokenHash) {
      evictCacheKey();
      throw new UnauthorizedException('invalid token');
    }

    let ok: boolean;
    try {
      ok = await argon2.verify(a.sessionTokenHash, token);
    } catch {
      evictCacheKey();
      throw new UnauthorizedException('invalid token');
    }
    if (!ok) {
      evictCacheKey();
      throw new UnauthorizedException('invalid token');
    }

    // Finds no deleted one. (svc-962-04)
    if (!(await this.ds.manager.existsBy(Organization, { organizationId: a.organizationId }))) {
      evictCacheKey();
      throw new UnauthorizedException('organization deleted');
    }

    if (a.status !== AgentStatusENUM.ACTIVE) {
      evictCacheKey();
      throw new UnauthorizedException('agent revoked');
    }

    this.checkIp(a.egressIpAllowlist ?? null, sourceIp);

    const ctx: AgentContext = {
      agentId: a.agentId,
      organizationId: a.organizationId,
      status: a.status,
      runsMaxConcurrent: a.runsMaxConcurrent,
    };

    // What was read may be from before a revoke that came meanwhile.
    if (this.invalidations !== invalidations) return ctx;
    this.cache.set(cacheKey, {
      ctx,
      allowlist: a.egressIpAllowlist ?? null,
      expiresAt: Date.now() + TTL_MS,
      agentId: a.agentId,
    });
    this.agentToCacheKey.set(a.agentId, cacheKey);
    return ctx;
  }

  invalidate(agentId: string): void {
    this.invalidations += 1;
    const key = this.agentToCacheKey.get(agentId);
    if (key) {
      this.cache.delete(key);
      this.agentToCacheKey.delete(agentId);
    }
  }

  /** After a time in which this server may have missed a revoke. */
  invalidateAll(): void {
    this.invalidations += 1;
    this.cache.clear();
    this.agentToCacheKey.clear();
  }

  private checkIp(allowlist: string[] | null, sourceIp: string): void {
    if (!allowlist || allowlist.length === 0) return;
    // SVC-BUG-007: ipaddr.parse throws on an empty/malformed sourceIp (e.g. Express
    // could not resolve the peer, or a malformed X-Forwarded-For under a misconfigured
    // trust proxy). Treat an unparseable source IP as not-in-allowlist and surface the
    // same 401 as any other denied IP, rather than letting a generic Error escape the
    // guard as an opaque 500.
    let addrs: ReturnType<typeof ipaddr.parse>[];
    try {
      // A dual-stack socket reports an IPv4 client as ::ffff:a.b.c.d. process() turns
      // that into plain IPv4; the original stays for entries in that form. (svc-002-02)
      addrs = [ipaddr.parse(sourceIp), ipaddr.process(sourceIp)];
    } catch {
      throw new UnauthorizedException('ip not in allowlist');
    }
    for (const cidr of allowlist) {
      try {
        // No prefix means one host. Postgres drops the /32 or /128 of a full-length
        // inet, so a stored '203.0.113.5/32' comes back bare. (svc-002-01, svc-004-12)
        const host = cidr.includes('/') ? null : ipaddr.parse(cidr);
        const [range, bits] = host ? [host, host.kind() === 'ipv6' ? 128 : 32] : ipaddr.parseCIDR(cidr);
        if (addrs.some((addr) => addr.kind() === range.kind() && addr.match([range, bits]))) return;
      } catch {
        continue;
      }
    }
    throw new UnauthorizedException('ip not in allowlist');
  }
}
