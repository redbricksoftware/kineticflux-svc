import { Inject, Injectable } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from './shared.constants.js';

// ThrottlerStorageRecord is not re-exported from the package barrel, so derive
// it from the ThrottlerStorage.increment return type (stays on the public API).
type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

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

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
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
