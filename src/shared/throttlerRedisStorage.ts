import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ThrottlerGenerateKeyFunction, ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { RedisUnavailableException } from './errors/infraUnavailable.js';
import { LocalThrottleCounters } from './localThrottleCounters.js';
import { SHARED_REDIS_CLIENT } from './shared.constants.js';

// ThrottlerStorageRecord is not re-exported from the package barrel, so derive
// it from the ThrottlerStorage.increment return type (stays on the public API).
type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

const COUNTED_LOCALLY_WITHOUT_REDIS = 'local-without-redis:';
const DEFAULT_LIMIT = 'default-limit:';

/** While Redis is down, one request in this time asks it again. The others do not wait for its timeout. */
export const REDIS_RETRY_INTERVAL_MS = 5_000;

/** The key of a count that each server keeps by itself while Redis is down. */
export const keyCountedLocallyWithoutRedis = (what: string): string => COUNTED_LOCALLY_WITHOUT_REDIS + createHash('sha256').update(what).digest('hex');

/**
 * `generateKey` for `@Throttle` on a route that has to keep working while Redis
 * is down and still needs a limit (D42): each server then counts by itself, so
 * the limit is per server. Every guard of the route takes the key from here, the
 * one per address and the one per account.
 */
export const countLocallyWithoutRedis: ThrottlerGenerateKeyFunction = (context, tracker, throttlerName) => keyCountedLocallyWithoutRedis(`${context.getClass().name}-${context.getHandler().name}-${throttlerName}-${tracker}`);

/** The same for the default limit of all routes, counted apart: a flood of ordinary requests must not push out the counts of sign-in attempts. */
export const countDefaultLimitLocallyWithoutRedis: ThrottlerGenerateKeyFunction = (context, tracker, throttlerName) =>
  countLocallyWithoutRedis(context, tracker, throttlerName).replace(COUNTED_LOCALLY_WITHOUT_REDIS, COUNTED_LOCALLY_WITHOUT_REDIS + DEFAULT_LIMIT);

/**
 * Cluster-global rate-limit storage for `@nestjs/throttler`.
 *
 * The default in-memory storage keeps each pod's counters local, so a
 * per-route limit (login / refresh / reset) is really `limit × podCount` — an
 * attacker rotates which pod serves the request to multiply the budget. Backing
 * the storage with Redis makes every pod share one counter, so the limit is
 * enforced across the whole cluster (svc-W10).
 *
 * The increment is ATOMIC via a single Lua script: INCR the hit counter, set
 * its PEXPIRE on the first hit of the window, and (when the window limit is
 * exceeded and a blockDuration is configured) set a block marker. No
 * read-then-write race — the whole transition happens inside one Redis round
 * trip, so concurrent requests across pods can never both observe "under limit"
 * and double-spend the budget.
 */
@Injectable()
export class ThrottlerRedisStorage implements ThrottlerStorage {
  /**
   * KEYS[1] = hit counter key, KEYS[2] = block key.
   * ARGV[1] = ttl (ms), ARGV[2] = limit, ARGV[3] = blockDuration (ms).
   * Returns { totalHits, timeToExpire (ms), isBlocked (0/1), timeToBlockExpire (ms) }.
   *
   * If the block key already exists the request is already blocked: report the
   * current hit count and the remaining block TTL without further incrementing
   * the window counter. Otherwise INCR; on the first hit set the window PEXPIRE;
   * if the count now exceeds the limit, arm the block key for blockDuration.
   */
  private static readonly INCREMENT_LUA = `
    local hitKey = KEYS[1]
    local blockKey = KEYS[2]
    local ttl = tonumber(ARGV[1])
    local limit = tonumber(ARGV[2])
    local blockDuration = tonumber(ARGV[3])

    local blockPttl = redis.call('pttl', blockKey)
    if blockPttl > 0 then
      local hits = tonumber(redis.call('get', hitKey)) or 0
      return { hits, redis.call('pttl', hitKey), 1, blockPttl }
    end

    local totalHits = redis.call('incr', hitKey)
    if totalHits == 1 then
      redis.call('pexpire', hitKey, ttl)
    end

    local timeToExpire = redis.call('pttl', hitKey)
    if timeToExpire < 0 then
      -- key has no expiry yet (race on first hit) — set it now.
      redis.call('pexpire', hitKey, ttl)
      timeToExpire = ttl
    end

    local isBlocked = 0
    local timeToBlockExpire = 0
    if totalHits > limit then
      if blockDuration > 0 then
        redis.call('set', blockKey, '1', 'PX', blockDuration)
        timeToBlockExpire = blockDuration
      else
        timeToBlockExpire = timeToExpire
      end
      isBlocked = 1
    end

    return { totalHits, timeToExpire, isBlocked, timeToBlockExpire }
  `;

  private static readonly TAKE_BACK_LUA = `if tonumber(redis.call('get', KEYS[1]) or '0') > 0 then redis.call('decr', KEYS[1]) end return 0`;

  private readonly logger = new Logger(ThrottlerRedisStorage.name);
  private readonly local = new LocalThrottleCounters();
  private readonly localDefaultLimit = new LocalThrottleCounters();
  /** The last moment at which Redis was known to be away or to have lost its counts. */
  private lastOutageAt = -Infinity;
  /** Set while Redis is away: until then nobody asks it. */
  private askRedisAgainAt: number | null = null;

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {
    // A Redis that restarts between two requests answers both of them, but its counts are gone.
    redis.on('close', () => {
      this.lastOutageAt = Date.now();
    });
  }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    if (!key.startsWith(COUNTED_LOCALLY_WITHOUT_REDIS)) {
      return this.incrementInRedis(key, ttl, limit, blockDuration, throttlerName).catch((err: unknown) => {
        this.logger.warn(`request refused, Redis did not count it: ${err instanceof Error ? err.message : String(err)}`);
        throw new RedisUnavailableException(err);
      });
    }

    // Counted here at all times, so that the count is complete when Redis goes away.
    const counters = key.startsWith(COUNTED_LOCALLY_WITHOUT_REDIS + DEFAULT_LIMIT) ? this.localDefaultLimit : this.local;
    const { startedAt, ...local } = counters.hit(`${throttlerName}:${key}`, ttl, limit, blockDuration);
    const now = Date.now();
    if (this.askRedisAgainAt !== null) {
      if (now < this.askRedisAgainAt) return local;
      this.askRedisAgainAt = now + REDIS_RETRY_INTERVAL_MS;
    }
    try {
      const shared = await this.incrementInRedis(key, ttl, limit, blockDuration, throttlerName);
      if (this.askRedisAgainAt !== null) {
        this.askRedisAgainAt = null;
        this.lastOutageAt = Date.now();
        this.logger.log('Redis answers again: request limits are shared by all servers');
      }
      // Redis does not know the attempts made without it. Until the window that
      // an outage touched has ended, the count of this server holds as well, so
      // nobody gets new attempts by making Redis come and go.
      return local.isBlocked && startedAt <= this.lastOutageAt ? local : shared;
    } catch (err) {
      this.lastOutageAt = Date.now();
      if (this.askRedisAgainAt === null) this.logger.warn(`Redis does not answer: this server counts requests by itself (${err instanceof Error ? err.message : String(err)})`);
      this.askRedisAgainAt = this.lastOutageAt + REDIS_RETRY_INTERVAL_MS;
      return local;
    }
  }

  /**
   * Undoes one `increment` without a block duration, for what is counted before it is done
   * and then was not done. If Redis does not answer, the attempt stays counted there.
   */
  async takeBack(key: string, throttlerName: string): Promise<void> {
    (key.startsWith(COUNTED_LOCALLY_WITHOUT_REDIS + DEFAULT_LIMIT) ? this.localDefaultLimit : this.local).takeBack(`${throttlerName}:${key}`);
    await this.redis.eval(ThrottlerRedisStorage.TAKE_BACK_LUA, 1, `kf:throttle:${throttlerName}:${key}`).catch((err: unknown) => {
      this.logger.warn(`an attempt stays counted, Redis did not take it back: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async incrementInRedis(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const hitKey = `kf:throttle:${throttlerName}:${key}`;
    const blockKey = `kf:throttle:block:${throttlerName}:${key}`;
    const raw = (await this.redis.eval(ThrottlerRedisStorage.INCREMENT_LUA, 2, hitKey, blockKey, String(ttl), String(limit), String(blockDuration))) as [number, number, number, number];

    const [totalHits, timeToExpire, isBlocked, timeToBlockExpire] = raw;
    return {
      totalHits,
      timeToExpire: Math.ceil(timeToExpire / 1000),
      isBlocked: isBlocked === 1,
      timeToBlockExpire: Math.ceil(timeToBlockExpire / 1000),
    };
  }
}
