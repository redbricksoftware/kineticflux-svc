import type { Redis } from 'ioredis';

/**
 * Generic weighted Redis token-bucket debit: `INCRBY key weight`, with
 * `EXPIRE key windowSeconds` set atomically on the write that FIRST creates
 * the key in this window (single Lua round-trip — no separate TTL check, no
 * race between the increment and the expiry).
 *
 * "First write in this window" is detected as `post-increment count ===
 * weight-just-applied` — true iff Redis initialized the key at 0 before this
 * INCRBY, which only happens once per window regardless of how many
 * concurrent callers race the increment (the whole INCRBY+conditional-EXPIRE
 * pair is one atomic Lua script execution).
 *
 * Callers own their own fail-open/fail-closed policy: this function does not
 * catch Redis errors — it lets them propagate — because the correct
 * degraded-mode behavior differs per call site (e.g. an abuse-prevention
 * enqueue cap fails CLOSED; a best-effort outbound-notification cap may
 * choose to fail OPEN). See `runs/guards/org-run-rate-limit.util.ts` and
 * `webhookOutbound/services/webhookOutboundDispatcher.service.ts` for the two
 * current policies.
 *
 * Shared by every per-org (or other keyed) rate limiter in svc so the
 * INCRBY+EXPIRE mechanics — and any future correctness fix to them — live in
 * exactly one place instead of drifting across guards/services.
 */
const INCRBY_EXPIRE_LUA = `local c = redis.call('INCRBY', KEYS[1], ARGV[2])
if c == tonumber(ARGV[2]) then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;

/**
 * Debits `weight` tokens from the bucket at `key`, resetting the window's
 * TTL to `windowSeconds` the first time this window's key is created.
 * Returns the post-increment count. A non-positive `weight` is a no-op
 * (returns 0 without any Redis round-trip) — used by callers whose actual
 * unit-of-work count can legitimately be zero (e.g. a bulk rerun that
 * resolved zero matching rows).
 */
export async function debitOrgTokenBucket(redis: Redis, key: string, weight: number, windowSeconds: number): Promise<number> {
  if (weight <= 0) return 0;
  const result = await redis.eval(INCRBY_EXPIRE_LUA, 1, key, String(windowSeconds), String(weight));
  return result as number;
}

/**
 * RESERVE variant: debits `weight` only if it FITS under `limit`, atomically.
 *
 * `debitOrgTokenBucket` above is debit-then-let-the-caller-check, which is fine
 * for weight=1 but poisons the bucket for weighted callers: a weight-500 call
 * against a 60/min bucket applies all 500 tokens and only then discovers it is
 * over, leaving the bucket far past the cap for the rest of the window — so
 * every unrelated weight-1 call from the same org is rejected too, even though
 * the rejected call did no work at all.
 *
 * Reserving instead means a rejected call costs nothing and the bucket never
 * climbs past `limit`. A weight larger than `limit` can therefore never be
 * admitted at any fill level — that is the cap doing its job, and the caller is
 * responsible for chunking if it wants partial progress.
 *
 * The check and the increment are one atomic Lua execution, so concurrent
 * callers cannot both observe room for the last token. The EXPIRE-on-first-write
 * rule is identical to `debitOrgTokenBucket`'s — see its comment.
 *
 * Returns `{ allowed, count }`; on rejection `count` is the bucket's CURRENT
 * (undebited) level, for logging. Redis errors propagate — callers own their
 * fail-open/fail-closed policy, same contract as `debitOrgTokenBucket`.
 */
const RESERVE_INCRBY_EXPIRE_LUA = `local w = tonumber(ARGV[2])
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
if c + w > tonumber(ARGV[3]) then return {0, c} end
local n = redis.call('INCRBY', KEYS[1], w)
if n == w then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {1, n}`;

export async function reserveOrgTokenBucket(redis: Redis, key: string, weight: number, windowSeconds: number, limit: number): Promise<{ allowed: boolean; count: number }> {
  if (weight <= 0) return { allowed: true, count: 0 };
  const [allowed, count] = (await redis.eval(RESERVE_INCRBY_EXPIRE_LUA, 1, key, String(windowSeconds), String(weight), String(limit))) as [number, number];
  return { allowed: allowed === 1, count };
}

const RESERVE_UP_TO_LUA = `local c = tonumber(redis.call('GET', KEYS[1]) or '0')
local w = math.min(tonumber(ARGV[2]), tonumber(ARGV[3]) - c)
if w <= 0 then return 0 end
local n = redis.call('INCRBY', KEYS[1], w)
if n == w then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return w`;

/** The same for a caller that can do a part of its work: takes as many of `most` tokens as are left, and says how many. */
export async function reserveUpToOrgTokenBucket(redis: Redis, key: string, most: number, windowSeconds: number, limit: number): Promise<number> {
  if (most <= 0) return 0;
  return (await redis.eval(RESERVE_UP_TO_LUA, 1, key, String(windowSeconds), String(most), String(limit))) as number;
}
