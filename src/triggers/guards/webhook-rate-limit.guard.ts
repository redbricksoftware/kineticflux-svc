import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import ipaddr from 'ipaddr.js';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

// Number(env)-fail-open sweep: a malformed value silently resolved to NaN,
// making `count > NaN` always false — the per-trigger cap would be silently
// DISABLED rather than surfacing the misconfiguration.
export const WEBHOOK_RATE_LIMIT_PER_MIN = requirePosIntEnv('WEBHOOK_RATE_LIMIT_PER_MIN', process.env.WEBHOOK_RATE_LIMIT_PER_MIN, 60);
// Per-source-IP ceiling for the unauthenticated webhook ingress (svc-flows-runs-4).
// Higher than the per-trigger cap because one IP legitimately fans many triggers,
// but still bounded so a single source can't flood the endpoint across many
// (flowId, triggerId) pairs. `req.ip` is reliable: main.ts sets `trust proxy`
// (fail-closed in prod when TRUST_PROXY is unset), so this reflects the real
// client behind the LB, not the LB's address.
export const WEBHOOK_IP_RATE_LIMIT_PER_MIN = requirePosIntEnv('WEBHOOK_IP_RATE_LIMIT_PER_MIN', process.env.WEBHOOK_IP_RATE_LIMIT_PER_MIN, 300);
const WINDOW_SECONDS = 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;

/**
 * Maximum number of distinct keys kept in EITHER in-process fallback Map (the
 * per-trigger map and the per-IP map) during a Redis outage (svc-35-F3 /
 * XC-dos-limits-F7).
 *
 * Without this cap a sustained outage combined with a flood of distinct keys
 * (triggerId path params, or source IPs / IPv6 /64 prefixes) grows a Map without
 * bound, turning a Redis blip into a slow memory-leak vector on svc pods. When a
 * Map is at IN_PROCESS_MAP_MAX and a genuinely NEW key arrives, we first sweep
 * expired windows (webhookratel-1-4 — a stale window must not lock out a new key)
 * and, only if the Map is STILL full of ACTIVE windows, reject that new key
 * conservatively (return cap+1 → 429). Keys with an active window are always
 * counted against their real window.
 *
 * 10 000 entries × ~128 bytes/entry ≈ 1.3 MB worst-case per Map (≈2.6 MB across
 * both) — a trivial bound for the svc pod heap.
 */
export const IN_PROCESS_MAP_MAX = requirePosIntEnv('WEBHOOK_RL_INPROCESS_MAP_MAX', process.env.WEBHOOK_RL_INPROCESS_MAP_MAX, 10_000);

interface InProcessWindow {
  count: number;
  windowStart: number;
}

/**
 * Normalize a client IP into the token used for its per-IP rate-limit bucket.
 *
 * IPv6 cap-bypass defence (webhookratel-1-2): a single IPv6 client is typically
 * delegated a whole /64 (2^64 addresses), so keying the bucket on the FULL
 * address lets one client rotate through its own prefix for a fresh 300/min
 * bucket per request — no cap at all. We collapse a real IPv6 address to its /64
 * network prefix (the top 4 of 8 hextets, low 4 zeroed) so the entire prefix
 * shares ONE cap.
 *
 * IPv4 is keyed by its full address (a single IPv4 host is one address). An
 * IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is normalized to that IPv4 form so
 * it is treated identically to the bare IPv4. An unparseable value (e.g. Express
 * handing back `undefined` → the 'unknown' sentinel) is passed through unchanged
 * so it still shares a single conservative bucket rather than throwing.
 */
export function bucketKeyForIp(ip: string): string {
  let addr: ReturnType<typeof ipaddr.parse>;
  try {
    addr = ipaddr.parse(ip);
  } catch {
    // Not a parseable IP (empty string, the 'unknown' sentinel, malformed) —
    // key by the raw value so it still shares a single bounded bucket.
    return ip;
  }
  if (addr.kind() === 'ipv4') {
    return addr.toNormalizedString();
  }
  const v6 = addr as InstanceType<typeof ipaddr.IPv6>;
  if (v6.isIPv4MappedAddress()) {
    return v6.toIPv4Address().toNormalizedString();
  }
  // Real IPv6 → collapse to the /64 network prefix so a client cannot rotate
  // through its /64 for a fresh bucket per request.
  const [h0, h1, h2, h3] = v6.parts;
  return new ipaddr.IPv6([h0, h1, h2, h3, 0, 0, 0, 0]).toNormalizedString();
}

/** Several modules have a guard of their own, so the requests are known to all of them. */
const countedByAddress = new WeakSet<object>();

/** The requests to a trigger in the current minute. WebhookIgnoredEvents takes some out again. */
export const webhookTriggerRateKey = (triggerId: string): string => `kf:wh:trigger:${triggerId}:rl`;

/**
 * Per-trigger AND per-source-IP Redis INCR+EXPIRE rate limiter for the
 * unauthenticated webhook ingress endpoint (POST /webhooks/:flowId/:triggerId).
 *
 * Decision: inline INCR+EXPIRE in svc rather than reusing runner/src/worker/rateLimit.ts.
 * That module is purpose-built for the connector rate-limit catalog (vendor + limitName +
 * Lua sliding-window scripts) and requires a CatalogReader — overkill for a simple
 * per-trigger HTTP counter.
 *
 * Two layers guard every request:
 *   - Layer 1 — per-source-IP: a coarse abuse cap (default 300/min via
 *     WEBHOOK_IP_RATE_LIMIT_PER_MIN) that bounds how hard a single source can
 *     hammer the endpoint across MANY (flowId, triggerId) pairs — each bad
 *     request still costs a DB trigger lookup + graph scan + (for signed
 *     triggers) a Vault read before the 401, so the per-trigger cap alone leaves
 *     an unauthenticated amplification vector. Checked first so a flood is
 *     rejected before we even touch the per-trigger counter.
 *   - Layer 2 — per-trigger: the functional cap (default 60 req/min/triggerId
 *     via WEBHOOK_RATE_LIMIT_PER_MIN). A verified event of a type that is not
 *     selected is taken out of the count again, see WebhookIgnoredEvents.
 *
 * Degraded-mode policy (svc-auth-rbac-9 / svc-flows-runs-4 / THEME-FAILOPEN-RL):
 * a Redis blip must never turn webhooks into a hard outage, but it must ALSO not
 * silently remove the abuse/flood caps. BOTH layers therefore degrade the SAME
 * way on a Redis error — they do NOT fail closed (429) and they do NOT fail wide
 * open. Instead each falls back to a short-TTL IN-PROCESS counter that still
 * enforces its cap per replica, and emits a metric so a sustained outage is
 * visible/alertable:
 *   - Layer 1 (per-IP): on a Redis error, emit `webhookIpRlRedisError` and fall
 *     back to the in-process per-IP counter. This preserves a MEANINGFUL coarse
 *     abuse ceiling (still 300/min/IP/replica) without hard-429-ing every
 *     legitimate webhook — the earlier fail-CLOSED behaviour negated the
 *     top-level "never a hard outage" promise and made Layer 2's fallback dead
 *     code, since a full Redis outage 429'd here first (webhookratel-1-1).
 *   - Layer 2 (per-trigger): on a Redis error, emit `webhookRlFailOpen` and fall
 *     back to the in-process per-trigger counter.
 *
 * The in-process fallback is per-replica (not cluster-global) and resets on pod
 * restart — an acceptable degraded mode that keeps a coarse cap. Both maps are
 * hard-bounded at IN_PROCESS_MAP_MAX (with an expired-window sweep before any
 * new-key reject) so the outage itself cannot be turned into a memory-leak DoS.
 */
@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookRateLimitGuard.name);

  // Per-replica fallback used only while Redis is unavailable. Entries persist
  // until either their key is re-accessed (its window is reset in place) or the
  // Map fills and a sweep reclaims expired windows (see incrementInProcessWindow);
  // the Map is hard-bounded at IN_PROCESS_MAP_MAX regardless.
  private readonly inProcessWindows = new Map<string, InProcessWindow>();
  // Sibling of inProcessWindows for the per-IP layer's Redis-error fallback.
  private readonly inProcessIpWindows = new Map<string, InProcessWindow>();

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  /** Layer 1 alone. It is called before the body is read; the guard then does not count the request again. */
  async countAddress(req: { ip?: string }): Promise<void> {
    if (countedByAddress.has(req)) return;
    countedByAddress.add(req);
    await this.enforceIpLimit(req.ip ?? 'unknown');
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ params?: { triggerId?: string }; ip?: string }>();

    // Layer 1 — per-source-IP abuse cap. Checked first so a flood from one source
    // is rejected before we even touch the per-trigger counter.
    await this.countAddress(req);

    // Guards run BEFORE pipes, so ParseUUIDPipe has not seen the id yet: it is any text. As part of a
    // key it could name another counter, such as that of a sender's address. (svc-990-01)
    if (!isUUID(req.params?.triggerId)) throw new HttpException({ error: 'bad_request' }, HttpStatus.BAD_REQUEST);
    const triggerId = (req.params!.triggerId as string).toLowerCase();

    // Layer 2 — per-trigger functional cap.
    const key = webhookTriggerRateKey(triggerId);
    let count: number;
    try {
      // Atomic increment-and-conditionally-set-TTL via a Lua script.
      // INCR + separate EXPIRE is non-atomic: if svc crashes between the two
      // commands the key lives forever (no TTL) and that triggerId is
      // permanently rate-limited.  The Lua approach runs both in a single
      // Redis round-trip and is atomic from Redis's perspective.
      const result = await this.redis.eval(INCR_EXPIRE_LUA, 1, key, String(WINDOW_SECONDS));
      count = result as number;
    } catch (err) {
      // Redis unavailable: emit the fail-open metric and degrade to the
      // in-process per-replica counter rather than unconditionally allowing.
      KFMetrics.webhookRlFailOpen.add(1);
      this.logger.warn(`webhook rate limit redis error — falling back to in-process counter: ${(err as Error).message}`);
      count = this.inProcessIncrement(triggerId);
    }
    if (count > WEBHOOK_RATE_LIMIT_PER_MIN) {
      KFMetrics.webhookTriggerRlExceeded.add(1);
      throw new HttpException({ error: 'too_many_requests', retryAfterSeconds: WINDOW_SECONDS }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }

  /**
   * Per-source-IP token bucket. On a Redis error it degrades to a COARSE
   * in-process per-replica counter (mirroring the per-trigger fallback) rather
   * than failing closed — a Redis blip must never turn webhooks into a hard
   * outage, and the in-process cap still enforces a meaningful abuse ceiling.
   * Throws 429 on cap-exceeded (Redis OR in-process); returns void on pass.
   */
  private async enforceIpLimit(ip: string): Promise<void> {
    const bucket = bucketKeyForIp(ip);
    const ipKey = `kf:wh:ip:${bucket}:rl`;
    let ipCount: number;
    try {
      const result = await this.redis.eval(INCR_EXPIRE_LUA, 1, ipKey, String(WINDOW_SECONDS));
      ipCount = result as number;
    } catch (err) {
      // Degrade to the in-process per-IP counter. Emit a metric so a sustained
      // outage is alertable; the coarse per-replica cap still bounds abuse.
      KFMetrics.webhookIpRlRedisError.add(1);
      this.logger.warn(`webhook IP rate limit redis error — falling back to in-process counter: ${(err as Error).message}`);
      ipCount = this.inProcessIpIncrement(bucket);
    }
    if (ipCount > WEBHOOK_IP_RATE_LIMIT_PER_MIN) {
      KFMetrics.webhookIpRlExceeded.add(1);
      throw new HttpException({ error: 'too_many_requests', retryAfterSeconds: WINDOW_SECONDS }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /**
   * Per-trigger Redis-error fallback counter. See incrementInProcessWindow.
   */
  private inProcessIncrement(triggerId: string, now: number = Date.now()): number {
    return this.incrementInProcessWindow(this.inProcessWindows, triggerId, WEBHOOK_RATE_LIMIT_PER_MIN, now);
  }

  /**
   * Per-IP Redis-error fallback counter. See incrementInProcessWindow.
   */
  private inProcessIpIncrement(bucket: string, now: number = Date.now()): number {
    return this.incrementInProcessWindow(this.inProcessIpWindows, bucket, WEBHOOK_IP_RATE_LIMIT_PER_MIN, now);
  }

  /**
   * Increment and return the per-replica count for `key` in the current fixed
   * window. Starts a fresh window when none exists or the prior one has expired.
   * Used only on the Redis-error fallback path.
   *
   * Bounded-size defence (svc-35-F3 / XC-dos-limits-F7): if the Map already holds
   * IN_PROCESS_MAP_MAX distinct windows and `key` has NO active window, first
   * sweep expired windows (webhookratel-1-4 — reclaim stale entries so a sustained
   * outage with a churn of distinct keys does not lock out every new key). Only if
   * the Map is STILL full of ACTIVE windows do we reject conservatively (return
   * cap+1) rather than letting the Map grow without bound. This prevents a
   * Redis-outage + spray-of-distinct-keys from leaking unbounded memory on svc pods.
   */
  private incrementInProcessWindow(windows: Map<string, InProcessWindow>, key: string, cap: number, now: number): number {
    const existing = windows.get(key);
    if (existing && now - existing.windowStart < WINDOW_MS) {
      existing.count += 1;
      return existing.count;
    }
    if (!existing && windows.size >= IN_PROCESS_MAP_MAX) {
      // Map is full and this is a genuinely new key. Reclaim expired windows
      // before rejecting — a stale window must not lock out a live request.
      this.sweepExpiredWindows(windows, now);
      if (windows.size >= IN_PROCESS_MAP_MAX) {
        // Still full of ACTIVE windows → a genuine flood. Reject conservatively.
        return cap + 1;
      }
    }
    // New key, or an existing-but-expired window: (re)start the window in place.
    windows.set(key, { count: 1, windowStart: now });
    return 1;
  }

  /** Delete every window whose fixed window has already elapsed. */
  private sweepExpiredWindows(windows: Map<string, InProcessWindow>, now: number): void {
    for (const [key, window] of windows) {
      if (now - window.windowStart >= WINDOW_MS) {
        windows.delete(key);
      }
    }
  }
}

// Atomic INCR + first-write EXPIRE in one round-trip (shared by both layers).
const INCR_EXPIRE_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;
