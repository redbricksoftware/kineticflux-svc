import { Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { Inject } from '@nestjs/common';
import type { RateLimiter } from '@kineticflux/shared-dto/dist/rateLimits/RateLimiter';
import type { RateLimitReading } from '@kineticflux/shared-dto/dist/rateLimits/RateLimitReading';
import { SLIDING_WINDOW_LUA_SCRIPT, SLIDING_WINDOW_READ_LUA_SCRIPT } from '@kineticflux/shared-dto/dist/rateLimits/sliding-window.lua';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/dist/rateLimits/ConnectorRateLimit.entity';

export const SVC_REDIS_CLIENT = 'SVC_REDIS_CLIENT';

/**
 * Sentinel reading returned when Redis is unavailable.
 * Mirrors the runner worker's adapter behaviour — a Redis blip must never
 * break the dashboard endpoint.
 */
const UNKNOWN_READING: RateLimitReading = {
  current: 0,
  max: null,
  utilizationPct: null,
  remaining: null,
  windowSeconds: null,
  observedAt: Date.now(),
};

/**
 * svc-side copy of the worker's `RedisRateLimiter`.
 *
 * Deliberate copy (not imported from runner/dist/worker) per spec §8 — svc must
 * not reach into runner's worker subpath, and shared-dto cannot carry ioredis.
 *
 * The Lua script source (`SLIDING_WINDOW_LUA_SCRIPT`, `SLIDING_WINDOW_READ_LUA_SCRIPT`)
 * is imported from shared-dto so any algorithm change is reflected in both adapters
 * at the next deploy without drift.
 *
 * `consume()` is implemented (writes + increments) but the svc dashboard endpoint
 * only ever calls `read()`. `consume()` is here for interface completeness and
 * symmetry with the runner adapter.
 *
 * Failure-mode contract (spec §4 "Failure mode"):
 *  - Log WARN, return UNKNOWN_READING sentinel.
 *  - Never throw — a Redis blip must not interrupt callers.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §8
 */
@Injectable()
export class SvcRedisRateLimiter implements RateLimiter {
  private readonly logger = new Logger(SvcRedisRateLimiter.name);

  /** EVALSHA hash for the consume (write) Lua script. Loaded once at first call. */
  private consumeSha: string | null = null;

  /** EVALSHA hash for the read-only Lua script. Loaded once at first call. */
  private readSha: string | null = null;

  /**
   * Catalog rows loaded at startup + refreshed every 5 minutes.
   * Used for the §Q8 guard: reject limitName values not in the catalog to
   * prevent unbounded Redis key cardinality.
   */
  private catalog: Map<string, ConnectorRateLimit> = new Map();
  private catalogLoadedAt = 0;
  private readonly CATALOG_TTL_MS = 5 * 60 * 1000;

  constructor(@Inject(SVC_REDIS_CLIENT) private readonly redis: Redis) {}

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  async consume(args: { organizationId: string; vendor: string; limitName: string }): Promise<RateLimitReading> {
    try {
      const catalogRow = await this.findCatalogRow(args.vendor, args.limitName);
      if (!catalogRow) {
        return { ...UNKNOWN_READING, observedAt: Date.now() };
      }

      const sha = await this.getConsumeSha();
      const key = this.buildKey(args);
      const nowMs = Date.now();
      const windowMs = catalogRow.windowSeconds * 1000;
      const member = `${nowMs}:${this.randomSuffix()}`;
      const ttlSeconds = catalogRow.windowSeconds * 2;

      const count = (await this.redis.evalsha(sha, 1, key, String(nowMs), String(windowMs), member, String(ttlSeconds), String(catalogRow.maxRequests))) as number;

      return this.buildReading(count, catalogRow, nowMs);
    } catch (err) {
      this.logger.warn(
        { err, vendor: args.vendor, limitName: args.limitName, orgId: args.organizationId },
        'SvcRedisRateLimiter.consume failed — returning unknown reading',
      );
      return { ...UNKNOWN_READING, observedAt: Date.now() };
    }
  }

  async read(args: { organizationId: string; vendor: string; limitName: string }): Promise<RateLimitReading> {
    try {
      const catalogRow = await this.findCatalogRow(args.vendor, args.limitName);
      if (!catalogRow) {
        return { ...UNKNOWN_READING, observedAt: Date.now() };
      }

      const sha = await this.getReadSha();
      const key = this.buildKey(args);
      const nowMs = Date.now();
      const windowMs = catalogRow.windowSeconds * 1000;

      const count = (await this.redis.evalsha(sha, 1, key, String(nowMs), String(windowMs))) as number;

      return this.buildReading(count, catalogRow, nowMs);
    } catch (err) {
      this.logger.warn(
        { err, vendor: args.vendor, limitName: args.limitName, orgId: args.organizationId },
        'SvcRedisRateLimiter.read failed — returning unknown reading',
      );
      return { ...UNKNOWN_READING, observedAt: Date.now() };
    }
  }

  // ---------------------------------------------------------------------------
  // Catalog cache (§Q8 guard: limitName must be catalog-known)
  // ---------------------------------------------------------------------------

  /**
   * Called by the RateLimitsService to pre-populate the catalog cache from
   * the database. This avoids the chicken-and-egg problem of needing Redis
   * catalog lookup before the DB read.
   *
   * In practice the service calls `read()` only after fetching catalog rows,
   * so it passes those rows directly rather than having the adapter re-query.
   */
  setCatalogRows(rows: ConnectorRateLimit[]): void {
    this.catalog = new Map(rows.map((r) => [`${r.vendor}:${r.limitName}`, r]));
    this.catalogLoadedAt = Date.now();
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async findCatalogRow(vendor: string, limitName: string): Promise<ConnectorRateLimit | null> {
    return this.catalog.get(`${vendor}:${limitName}`) ?? null;
  }

  private buildKey(args: { organizationId: string; vendor: string; limitName: string }): string {
    return `rl:${args.organizationId.toLowerCase()}:${args.vendor.toLowerCase()}:${args.limitName.toLowerCase()}`;
  }

  private buildReading(count: number, row: ConnectorRateLimit, nowMs: number): RateLimitReading {
    const max = row.maxRequests;
    return {
      current: count,
      max,
      utilizationPct: Math.floor((count / max) * 100),
      remaining: Math.max(0, max - count),
      windowSeconds: row.windowSeconds,
      observedAt: nowMs,
    };
  }

  private async getConsumeSha(): Promise<string> {
    if (!this.consumeSha) {
      this.consumeSha = String(await this.redis.script('LOAD', SLIDING_WINDOW_LUA_SCRIPT));
    }
    return this.consumeSha;
  }

  private async getReadSha(): Promise<string> {
    if (!this.readSha) {
      this.readSha = String(await this.redis.script('LOAD', SLIDING_WINDOW_READ_LUA_SCRIPT));
    }
    return this.readSha;
  }

  private randomSuffix(): string {
    return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  }
}
