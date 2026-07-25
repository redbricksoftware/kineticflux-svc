import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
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
 * Maximum number of distinct triggerId entries kept in the in-process fallback
 * Map during a Redis outage (svc-35-F3 / XC-dos-limits-F7).
 *
 * Without this cap a sustained outage combined with a flood of distinct
 * triggerId path params grows the Map without bound, turning a Redis blip into
 * a slow memory-leak vector on svc pods.  Once the Map reaches IN_PROCESS_MAX
 * entries any NEW triggerId key is rejected with 429 (conservative) — only
 * triggerIds that already have an active window are counted against their real
 * window.  Existing windows continue to be evicted lazily as usual.
 *
 * 10 000 entries × ~128 bytes/entry ≈ 1.3 MB worst-case — a trivial bound
 * for the svc pod heap.
 */
const IN_PROCESS_MAP_MAX = requirePosIntEnv('WEBHOOK_RL_INPROCESS_MAP_MAX', process.env.WEBHOOK_RL_INPROCESS_MAP_MAX, 10_000);

interface InProcessWindow {
  count: number;
  windowStart: number;
}

/**
 * Per-trigger Redis INCR+EXPIRE rate limiter for the unauthenticated webhook
 * ingress endpoint (POST /webhooks/:flowId/:triggerId).
 *
 * Decision: inline INCR+EXPIRE in svc rather than reusing runner/src/worker/rateLimit.ts.
 * That module is purpose-built for the connector rate-limit catalog (vendor + limitName +
 * Lua sliding-window scripts) and requires a CatalogReader — overkill for a simple
 * per-trigger HTTP counter.
 *
 * Degraded-mode policy (svc-auth-rbac-9 / THEME-FAILOPEN-RL): a Redis blip must
 * never turn webhooks into a hard outage, but it must ALSO not silently remove
 * the only per-trigger flood cap. On a Redis error we:
 *   1. emit the `kf.webhook_rate_limit.redis_failopen_total` metric (so a
 *      sustained outage is visible in dashboards / alertable), and
 *   2. fall back to a short-TTL IN-PROCESS counter that still enforces the cap
 *      per replica. This is per-replica (not cluster-global) and resets on pod
 *      restart — an acceptable degraded mode that keeps a coarse flood cap.
 *
 * The per-trigger cap defaults to 60 req/min/triggerId (WEBHOOK_RATE_LIMIT_PER_MIN).
 *
 * Per-source-IP layer (svc-flows-runs-4 / THEME-FAILOPEN-RL): in ADDITION to the
 * per-trigger functional limit, a coarse per-source-IP cap (default 300/min via
 * WEBHOOK_IP_RATE_LIMIT_PER_MIN) bounds how hard a single source can hammer the
 * endpoint across MANY (flowId, triggerId) pairs — each bad request still costs a
 * DB trigger lookup + graph scan + (for signed triggers) a Vault read before the
 * 401, so the per-trigger cap alone leaves an unauthenticated amplification vector.
 *
 * The two layers have DIFFERENT degraded-mode policies on a Redis error:
 *   - per-trigger (functional): fail-OPEN → degrade to the in-process counter
 *     (a Redis blip must never hard-outage webhooks).
 *   - per-IP (abuse-prevention): fail-CLOSED → 429. This layer exists precisely to
 *     stop a flood; allowing it through during a Redis blip would remove the only
 *     abuse cap in exactly the window an attacker would exploit. We emit a metric so
 *     a sustained Redis outage is alertable rather than silent.
 */
@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookRateLimitGuard.name);

  // Per-replica fallback used only while Redis is unavailable. Evicted lazily
  // (a stale window is reset on the next access) so the map stays bounded to the
  // set of triggerIds seen within the current window.
  private readonly inProcessWindows = new Map<string, InProcessWindow>();

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ params?: { triggerId?: string }; ip?: string }>();
    const triggerId = req.params?.triggerId;
    if (!triggerId || typeof triggerId !== 'string') {
      // Belt-and-braces: ParseUUIDPipe at the controller will already have
      // rejected non-UUIDs, but guards run BEFORE pipes — so we still need
      // a basic shape check here.
      throw new HttpException({ error: 'bad_request' }, HttpStatus.BAD_REQUEST);
    }

    // Layer 1 — per-source-IP abuse cap (fail-CLOSED). Checked first so a flood
    // from one source is rejected before we even touch the per-trigger counter.
    await this.enforceIpLimit(req.ip ?? 'unknown');

    // Layer 2 — per-trigger functional cap (fail-OPEN → in-process fallback).
    const key = `kf:wh:${triggerId}:rl`;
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
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }

  /**
   * Per-source-IP token bucket. Fails CLOSED (429) on a Redis error — this is the
   * abuse-prevention layer, not the functional one. Throws on cap-exceeded or
   * Redis error; returns void on pass.
   */
  private async enforceIpLimit(ip: string): Promise<void> {
    const ipKey = `kf:wh:ip:${ip}:rl`;
    let ipCount: number;
    try {
      const result = await this.redis.eval(INCR_EXPIRE_LUA, 1, ipKey, String(WINDOW_SECONDS));
      ipCount = result as number;
    } catch (err) {
      // Fail CLOSED: the IP cap is the abuse barrier. Removing it during a Redis
      // blip would expose the unauthenticated amplification vector. Emit a metric
      // so a sustained outage is alertable.
      KFMetrics.webhookIpRlRedisError.add(1);
      this.logger.warn(`webhook IP rate limit redis error — failing closed (429): ${(err as Error).message}`);
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (ipCount > WEBHOOK_IP_RATE_LIMIT_PER_MIN) {
      KFMetrics.webhookIpRlExceeded.add(1);
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /**
   * Increment and return the per-replica count for this trigger in the current
   * fixed window. Starts a fresh window when none exists or the prior one has
   * expired. Used only on the Redis-error fallback path.
   *
   * Bounded-size defence (svc-35-F3 / XC-dos-limits-F7): if the Map already
   * holds IN_PROCESS_MAP_MAX distinct trigger windows and this triggerId has NO
   * active window, reject conservatively (return cap+1) rather than letting the
   * Map grow without bound.  This prevents a Redis-outage + spray-of-distinct-
   * triggerIds from leaking unbounded memory on svc pods.
   */
  private inProcessIncrement(triggerId: string, now: number = Date.now()): number {
    const existing = this.inProcessWindows.get(triggerId);
    if (!existing || now - existing.windowStart >= WINDOW_MS) {
      // New or expired entry — check the map size cap before inserting.
      if (!existing && this.inProcessWindows.size >= IN_PROCESS_MAP_MAX) {
        // Map is full and this is a genuinely new triggerId.  Reject conservatively.
        return WEBHOOK_RATE_LIMIT_PER_MIN + 1;
      }
      this.inProcessWindows.set(triggerId, { count: 1, windowStart: now });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }
}

// Atomic INCR + first-write EXPIRE in one round-trip (shared by both layers).
const INCR_EXPIRE_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;
