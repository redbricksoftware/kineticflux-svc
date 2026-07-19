import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from './shared.constants.js';

/**
 * Shared multi-pod leader-lock util built on `SET key token NX PX ttl`.
 *
 * One svc replica wins the lock and runs a singleton task (a `@Cron` poller, a
 * prune job, etc); the others see `acquire() === false` and skip. The lock
 * auto-expires after `ttlMs`, so a crashed leader never wedges the task — the
 * next tick re-acquires once the TTL lapses. This is the canonical pattern that
 * future `@Cron` tasks inject instead of re-implementing the inline `SET … NX`.
 *
 * Each instance mints a per-process random token at construction. `release()`
 * is a check-and-del (Lua) that only deletes the key when this instance still
 * holds it, so a slow leader whose TTL already expired and was re-acquired by a
 * peer cannot delete the peer's lock.
 *
 * NOTE: like every `SET NX PX` distributed lock this is *not* a Redlock-grade
 * mutex — it assumes a single Redis and tolerates the rare double-run during a
 * failover. That is acceptable for the idempotent singleton jobs that use it
 * (health/queue pollers, prune crons); it is NOT a substitute for a real lease
 * where exactly-once execution is a correctness requirement.
 *
 * **Error contract (IMPORTANT for cron callers):**
 * If Redis is unavailable, `acquire` REJECTS with a connection error rather
 * than returning `false`. Callers MUST treat both `false` AND a rejection as
 * "skip this tick" and must NEVER proceed with the guarded work without
 * confirming the lock was acquired. For destructive or non-idempotent crons
 * (prune jobs, one-time rollups) this is a hard requirement — an unhandled
 * rejection that proceeds anyway could run concurrent work on multiple pods.
 * Wrap calls as: `const won = await lock.acquire(...).catch(() => false)` when
 * you want skip-on-error behavior without propagating the rejection.
 */
@Injectable()
export class RedisLeaderLockService {
  private readonly log = new Logger('RedisLeaderLock');

  /**
   * Per-process owner token. Distinct per instance so `release` can prove
   * ownership before deleting. Includes the pid + a random uuid so two pods
   * (and two instances within a pod) never collide.
   */
  private readonly token = `${process.pid}:${randomUUID()}`;

  // Check-and-del: only DEL when the stored value is still our token.
  // Returns 1 if we deleted our own lock, 0 otherwise.
  private static readonly RELEASE_LUA = `
    if redis.call('get', KEYS[1]) == ARGV[1] then
      return redis.call('del', KEYS[1])
    else
      return 0
    end
  `;

  // Sticky hold-and-renew: (re)assert + extend the lock IFF it is unheld OR
  // already ours. Atomic so two pods can't both win. Returns 1 when we hold it
  // after the call (newly-acquired OR renewed), 0 when a peer holds it.
  private static readonly ACQUIRE_OR_RENEW_LUA = `
    local cur = redis.call('get', KEYS[1])
    if cur == false or cur == ARGV[1] then
      redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2])
      return 1
    else
      return 0
    end
  `;

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Attempt to win the named lock for `ttlMs` milliseconds.
   *
   * @returns `true` iff THIS instance acquired the lock (the caller is leader for
   *   this round and may proceed). `false` means another instance holds it —
   *   skip the guarded work entirely.
   *
   * @throws If Redis is unavailable this method REJECTS. Callers MUST treat a
   *   rejection the same as `false` (i.e. skip the tick). For destructive /
   *   non-idempotent `@Cron` tasks use `.catch(() => false)` to absorb the
   *   error safely:
   *   ```ts
   *   const won = await this.leaderLock.acquire('my-job', 60_000).catch(() => false);
   *   if (!won) return;
   *   ```
   *   NEVER proceed with guarded work after an unhandled rejection.
   */
  async acquire(name: string, ttlMs: number): Promise<boolean> {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error(`RedisLeaderLock.acquire: ttlMs must be a positive integer, got ${ttlMs}`);
    }
    const res = await this.redis.set(this.keyFor(name), this.token, 'PX', ttlMs, 'NX');
    return res === 'OK';
  }

  /**
   * Sticky leader primitive: win the named lock if it is free, OR renew+extend
   * it if THIS instance already holds it. Atomic (Lua) so two pods can never
   * both win. Use this — instead of `acquire` — for a hold-and-renew poller that
   * wants a *stable* leader across ticks: the holder renews every tick (TTL set
   * comfortably above the interval) and keeps leadership, while peers see `false`
   * and skip. A crashed holder's key lapses after `ttlMs` and a peer takes over.
   *
   * Additive to `acquire` (SET NX) — the ~15 other single-shot cron consumers of
   * this util are unaffected; only the health/queue-health pollers opt in.
   *
   * @returns `true` iff THIS instance holds the lock after the call
   *   (newly-acquired OR renewed). `false` means a peer holds it — skip the tick.
   *
   * @throws Same error contract as `acquire`: if Redis is unavailable this
   *   REJECTS. Callers MUST treat a rejection the same as `false` (skip the
   *   tick) — wrap as `.catch(() => false)`. NEVER proceed after a rejection.
   */
  async acquireOrRenew(name: string, ttlMs: number): Promise<boolean> {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error(`RedisLeaderLock.acquireOrRenew: ttlMs must be a positive integer, got ${ttlMs}`);
    }
    const res = await this.redis.eval(RedisLeaderLockService.ACQUIRE_OR_RENEW_LUA, 1, this.keyFor(name), this.token, String(ttlMs));
    return res === 1;
  }

  /**
   * Release the named lock IF this instance still holds it (check-and-del).
   * Safe no-op when the lock is held by someone else or has already expired —
   * never throws on a not-held lock. Errors talking to Redis are swallowed and
   * logged: a failed release just lets the TTL reclaim the lock.
   */
  async release(name: string): Promise<void> {
    try {
      await this.redis.eval(RedisLeaderLockService.RELEASE_LUA, 1, this.keyFor(name), this.token);
    } catch (err) {
      // A failed release is non-fatal: the TTL guarantees the lock frees up.
      this.log.warn(`leader-lock release failed for "${name}" (TTL will reclaim): ${(err as Error).message}`);
    }
  }

  private keyFor(name: string): string {
    return `kf:leaderlock:${name}`;
  }
}
