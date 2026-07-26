import type { Redis } from 'ioredis';

/**
 * Cross-pod counting semaphore with self-expiring slots.
 *
 * Sibling of `debitOrgTokenBucket`: that one bounds a RATE (N events per window);
 * this one bounds CONCURRENCY (N holders at any instant). Reach for this when the
 * thing being limited is long-running and expensive — an LLM call, an outbound
 * batch — where "10 per minute" says nothing useful about how many are in flight.
 *
 * The state is a ZSET whose members are holder tokens scored by their expiry
 * instant. Every acquire first drops members whose score has passed, so a holder
 * that died mid-work (SIGKILL, OOM, network partition) frees its slot after `ttlMs`
 * without any process needing to notice — which a plain INCR/DECR counter cannot
 * do, since a crashed holder's DECR simply never happens and the counter leaks a
 * slot permanently.
 *
 * Being in Redis rather than process memory is the point: svc runs multiple pods,
 * and an in-process counter bounds one pod while N pods collectively overshoot by
 * N×limit.
 *
 * NOTE: like any single-Redis primitive this is not a Redlock-grade guarantee — a
 * failover can briefly double-count slots. That is fine for a cost/capacity ceiling
 * (the consequence is a short overshoot); it is NOT a mutex, so do not use it where
 * exactly-one-holder is a correctness requirement (use the advisory lock or
 * `RedisLeaderLockService` for that).
 *
 * Callers own their fail-open/fail-closed policy — neither function catches Redis
 * errors, matching the `orgTokenBucket` contract.
 */

/**
 * Purge expired holders, then admit this one iff the live count is under `limit`.
 * The purge + count + insert are one atomic Lua execution, so concurrent callers
 * across pods cannot all read the same under-limit count and all admit themselves.
 *
 * The key's own PEXPIRE is refreshed to `ttlMs` on every admission: the newest
 * member can outlive the key otherwise, and an idle org's key should not linger.
 */
const ACQUIRE_SLOT_LUA = `local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], now + ttl, ARGV[4])
redis.call('PEXPIRE', KEYS[1], ttl)
return 1`;

/**
 * Try to take one of `limit` slots on `key`, holding it for at most `ttlMs`.
 *
 * Non-blocking: returns `false` immediately when every slot is taken rather than
 * waiting, so callers decide whether "full" means skip, defer, or reject.
 *
 * `ttlMs` is a CEILING, not a lease to renew — size it above the longest the work
 * can possibly take (its own hard timeout plus headroom). Too short and a slot is
 * handed to a second holder while the first is still working, which silently
 * defeats the bound.
 *
 * @param token unique per acquisition; pass the SAME value to
 *   {@link releaseSemaphoreSlot}. A `randomUUID()` is the obvious choice — reusing a
 *   token across concurrent acquisitions collapses them into one ZSET member and
 *   under-counts the live holders.
 * @returns `true` iff a slot was taken (the caller now owes a release).
 */
export async function acquireSemaphoreSlot(redis: Redis, key: string, limit: number, ttlMs: number, token: string, nowMs: number = Date.now()): Promise<boolean> {
  const res = await redis.eval(ACQUIRE_SLOT_LUA, 1, key, String(nowMs), String(ttlMs), String(limit), token);
  return res === 1;
}

/**
 * Give back the slot held under `token`. A no-op when the slot already lapsed via
 * its TTL (the work outran `ttlMs`) or was never held — so it is safe to call
 * unconditionally on a cleanup path.
 */
export async function releaseSemaphoreSlot(redis: Redis, key: string, token: string): Promise<void> {
  await redis.zrem(key, token);
}
