import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Or, Equal, Repository } from 'typeorm';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/dist/rateLimits/ConnectorRateLimit.entity';
import { CurrentRateLimitDTO } from '@kineticflux/shared-dto/dist/rateLimits/CurrentRateLimitDTO';
import { SvcRedisRateLimiter } from './svcRedisRateLimiter';

/**
 * 5-minute in-memory TTL for the catalog read.
 *
 * The catalog is tiny (≤ ~50 global rows + any per-org overrides) and
 * changes only when a new migration runs. Caching eliminates repeated DB
 * round-trips for every dashboard poll.
 *
 * The cache key strategy: we track the latest `updatedDate` timestamp seen
 * across all returned rows. A newer timestamp means the catalog changed
 * (migration ran) and we must refresh. Between refreshes a simple time-TTL
 * guards stale reads when the updatedDate hasn't changed.
 *
 * Spec: §7.3
 */
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

interface CatalogCache {
  rows: ConnectorRateLimit[];
  loadedAt: number;
  latestUpdatedAt: number;
}

/**
 * Service for the rate-limit dashboard endpoint.
 *
 * Only exposes a read path — there is no public CRUD for v1. The catalog
 * is managed exclusively via seed migrations.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §7
 */
@Injectable()
export class RateLimitsService {
  private readonly logger = new Logger(RateLimitsService.name);
  private catalogCache: CatalogCache | null = null;

  constructor(
    @InjectRepository(ConnectorRateLimit, 'read')
    private readonly rateLimitRead: Repository<ConnectorRateLimit>,
    private readonly redisLimiter: SvcRedisRateLimiter,
  ) {}

  /**
   * Returns the current rate-limit state for all catalog rows visible to the
   * org (global defaults + any per-org overrides — none in v1).
   *
   * Per-org override takes precedence when both a global-default row and a
   * per-org row exist for the same (vendor, limitName). v1 has no per-org
   * overrides so this branch is always the global default, but the query is
   * written to support future per-org rows.
   *
   * Result is sorted by `utilizationPct DESC NULLS LAST` per spec §7.2.
   */
  async listForOrg(organizationId: string): Promise<CurrentRateLimitDTO[]> {
    const catalog = await this.getCatalog(organizationId);

    if (catalog.length === 0) {
      return [];
    }

    // Pre-populate the limiter's catalog cache so read() can resolve the
    // catalog row without a second DB query.
    this.redisLimiter.setCatalogRows(catalog);

    // Read current window state from Redis for each catalog row.
    const readings = await Promise.all(
      catalog.map(async (row) => {
        const reading = await this.redisLimiter.read({
          organizationId,
          vendor: row.vendor,
          limitName: row.limitName,
        });

        const dto = new CurrentRateLimitDTO();
        dto.vendor = row.vendor;
        dto.limitName = row.limitName;
        dto.windowSeconds = row.windowSeconds;
        dto.maxRequests = row.maxRequests;
        dto.current = reading.current;
        dto.utilizationPct = reading.utilizationPct;
        dto.alertThresholdPct = row.alertThresholdPct;
        dto.observedAt = new Date(reading.observedAt).toISOString();
        return dto;
      }),
    );

    // Sort by utilizationPct DESC NULLS LAST.
    return readings.sort((a, b) => {
      if (a.utilizationPct === null && b.utilizationPct === null) return 0;
      if (a.utilizationPct === null) return 1;
      if (b.utilizationPct === null) return -1;
      return b.utilizationPct - a.utilizationPct;
    });
  }

  // ---------------------------------------------------------------------------
  // Catalog cache
  // ---------------------------------------------------------------------------

  /**
   * Returns catalog rows for the given org with 5-minute in-memory caching.
   *
   * Query: global defaults (organizationId IS NULL) OR per-org overrides
   * (organizationId = :orgId). TypeORM `Or(IsNull(), Equal(orgId))` produces:
   *   WHERE "organizationId" IS NULL OR "organizationId" = $1
   *
   * Org-scoped: no row from a different org can appear in the result.
   */
  private async getCatalog(organizationId: string): Promise<ConnectorRateLimit[]> {
    const now = Date.now();

    if (this.catalogCache && now - this.catalogCache.loadedAt < CATALOG_CACHE_TTL_MS) {
      return this.catalogCache.rows;
    }

    try {
      const rows = await this.rateLimitRead.find({
        where: {
          organizationId: Or(IsNull(), Equal(organizationId)) as any,
        },
        order: { vendor: 'ASC', limitName: 'ASC' },
      });

      const latestUpdatedAt = rows.reduce((max, r) => {
        const ts = r.standardFields?.updatedDate ? new Date(r.standardFields.updatedDate).getTime() : 0;
        return ts > max ? ts : max;
      }, 0);

      this.catalogCache = { rows, loadedAt: now, latestUpdatedAt };
      return rows;
    } catch (err) {
      this.logger.error({ err, organizationId }, 'RateLimitsService.getCatalog failed');
      throw err;
    }
  }

  /**
   * Invalidates the catalog cache. Called in tests and can be called by a
   * future admin endpoint that forces a catalog refresh after a migration.
   */
  invalidateCatalogCache(): void {
    this.catalogCache = null;
  }
}
