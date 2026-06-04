import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull } from 'typeorm';
import type { Redis } from 'ioredis';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import type { CurrentRateLimitDTO } from '@kineticflux/shared-dto/rateLimits/CurrentRateLimitDTO';
import { RATE_LIMITS_REDIS_CLIENT } from '../rateLimits.constants.js';

/**
 * Read-path rate-limits service for the dashboard endpoint.
 *
 * Reads the catalog rows from DB (global defaults + any per-org overrides)
 * and enriches with the current sliding-window count from Redis.
 *
 * The "current" count is from ZCARD on the sliding-window sorted set key
 * `rl:<orgId>:<vendor>:<limitName>` after trimming expired members.
 * Returns 0 when the key does not exist (no consume() calls yet).
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §7.2
 */
@Injectable()
export class RateLimitsService {
  constructor(
    @InjectRepository(ConnectorRateLimit, 'read')
    private readonly catalogRead: Repository<ConnectorRateLimit>,
    @Inject(RATE_LIMITS_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async listForOrg(organizationId: string): Promise<CurrentRateLimitDTO[]> {
    // Fetch global-default rows (organizationId IS NULL) plus any org-specific
    // overrides. When both exist for the same (vendor, limitName), the per-org
    // row takes precedence in the result set (dedupe below).
    const rows = await this.catalogRead.find({
      where: [{ organizationId }, { organizationId: IsNull() }],
      order: { vendor: 'ASC', limitName: 'ASC' },
    });

    // Deduplicate: org-specific rows override globals for the same (vendor, limitName).
    const deduped = new Map<string, ConnectorRateLimit>();
    for (const row of rows) {
      const key = `${row.vendor}:${row.limitName}`;
      const existing = deduped.get(key);
      // Prefer org-specific over null (global default).
      if (!existing || row.organizationId !== null) {
        deduped.set(key, row);
      }
    }

    const nowMs = Date.now();
    const results: CurrentRateLimitDTO[] = [];

    for (const row of deduped.values()) {
      const redisKey = `rl:${organizationId}:${row.vendor}:${row.limitName}`;
      const windowMs = row.windowSeconds * 1000;

      // Trim expired members and count. Both commands target the same key;
      // use a pipeline for efficiency. Not fully atomic (Lua would be), but
      // sufficient for the read-only dashboard use case.
      let current = 0;
      try {
        const pipe = this.redis.pipeline();
        pipe.zremrangebyscore(redisKey, 0, nowMs - windowMs);
        pipe.zcard(redisKey);
        const pipeResults = await pipe.exec();
        if (pipeResults && pipeResults[1] && !pipeResults[1][0]) {
          current = (pipeResults[1][1] as number | null) ?? 0;
        }
      } catch {
        // Redis read failure — return 0 (fail-open per spec §4).
        // INTENTIONAL and acceptable as-is (svc-auth-rbac-9): this is read-only
        // DASHBOARD data, not an enforcement path. The worst case is
        // under-reporting utilization (0%) during a Redis blip — no request is
        // ever wrongly allowed or blocked here. The ENFORCEMENT fail-open lives
        // in WebhookRateLimitGuard, which now degrades to an in-process counter
        // and emits a metric rather than allowing unconditionally.
        current = 0;
      }

      const utilizationPct = row.maxRequests > 0 ? Math.floor((current / row.maxRequests) * 100) : null;

      results.push({
        vendor: row.vendor,
        limitName: row.limitName,
        windowSeconds: row.windowSeconds,
        maxRequests: row.maxRequests,
        current,
        utilizationPct,
        alertThresholdPct: row.alertThresholdPct,
        observedAt: new Date(nowMs).toISOString(),
      });
    }

    // Sort by utilizationPct DESC NULLS LAST.
    results.sort((a, b) => {
      if (a.utilizationPct === null && b.utilizationPct === null) return 0;
      if (a.utilizationPct === null) return 1; // nulls last
      if (b.utilizationPct === null) return -1;
      return b.utilizationPct - a.utilizationPct;
    });

    return results;
  }
}
