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
