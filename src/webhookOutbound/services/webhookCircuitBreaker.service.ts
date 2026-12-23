import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { debitOrgTokenBucket } from '../../shared/rateLimit/orgTokenBucket.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { WEBHOOK_CB_COOLDOWN_MS, WEBHOOK_CB_ENABLED, WEBHOOK_CB_THRESHOLD, WEBHOOK_CB_WINDOW_MS, webhookCircuitBreakerKey, webhookCircuitBreakerOpenKey } from './webhookCircuitBreaker.js';

/**
 * Per-HOST circuit breaker for outbound webhook delivery (RES-SVC-11r).
 *
 * ## State machine
 *
 * Two Redis keys per host (see `webhookCircuitBreaker.ts` for why two):
 *  - `kf:webhook:cb:<organization>:<host>`      — failure counter, TTL = `WEBHOOK_CB_WINDOW_MS`
 *  - `kf:webhook:cb:<organization>:<host>:open` — open marker,     TTL = `WEBHOOK_CB_COOLDOWN_MS`
 *
 * CLOSED    → no marker, counter under threshold. Deliver.
 * OPEN      → marker present. Defer without burning an attempt.
 * HALF-OPEN → marker expired, counter still at/over threshold. Deliver (probe);
 *             a 2xx clears both keys (closed), a host failure re-arms the
 *             marker (open again, logged again as a fresh transition).
 *
 * ## Fail-open, always
 *
 * Every method swallows Redis errors. The breaker exists to stop svc wasting
 * delivery slots on a host that is already down; it is never allowed to become
 * the reason a customer's webhook does not arrive. A Redis outage therefore
 * degrades to exactly the pre-RES-SVC-11r behaviour — deliver everything, let
 * BullMQ's own retries handle failure — rather than deferring or dropping.
 *
 * That is also why this rides `SHARED_REDIS_CLIENT` rather than opening a
 * connection of its own: it is the command-mode client that already carries
 * `commandTimeout` (`SHARED_REDIS_COMMAND_TIMEOUT_MS`) plus the factory's
 * sampled `'error'` listener. Without a `commandTimeout`, a command issued
 * while Redis is unreachable parks in ioredis' offline queue and NEVER settles
 * (`maxRetriesPerRequest: null` disables the only path that flushes it with an
 * error) — the `catch` blocks below would be dead code and the breaker check
 * would hang the delivery it was supposed to make cheaper. The webhook
 * dispatcher's per-org token bucket already rides this same client.
 */
@Injectable()
export class WebhookCircuitBreakerService {
  private readonly log = new Logger(WebhookCircuitBreakerService.name);

  constructor(
    @Inject(SHARED_REDIS_CLIENT)
    private readonly redis: Redis,
  ) {}

  /**
   * What one breaker stands for: the organization and the lowercased host of a delivery URL, or
   * `null` when it will not parse.
   *
   * Host, not origin: a receiver that is down is down on every port and scheme
   * it exposes, and grouping by host is what makes the breaker protect the
   * delivery slots rather than just one endpoint path. Many organizations may share a host
   * and each chooses what its own path answers, so none may stop the others (svc-121-05).
   */
  targetOf(organizationId: string, rawUrl: string): string | null {
    try {
      return `${organizationId}:${new URL(rawUrl).hostname.toLowerCase()}`;
    } catch {
      return null;
    }
  }

  /**
   * True when deliveries to `target` should be deferred right now.
   *
   * Fails OPEN (returns `false`, i.e. "deliver") on any Redis error.
   */
  async isOpen(target: string): Promise<boolean> {
    if (!WEBHOOK_CB_ENABLED) return false;
    try {
      return (await this.redis.exists(webhookCircuitBreakerOpenKey(target))) === 1;
    } catch (err) {
      this.log.warn(`webhook circuit breaker unavailable target=${target} — failing OPEN (delivering): ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Counts one host-level delivery failure, tripping the breaker when the
   * window total reaches `WEBHOOK_CB_THRESHOLD`.
   *
   * The trip is claimed with `SET … NX PX cooldown`, so exactly one caller wins
   * the transition and logs it — across every replica, and across every job
   * that piles onto an already-open host. That is what keeps this to "one log
   * per trip transition, not per skipped job". Once the marker expires and a
   * half-open probe fails, the NX succeeds again and the re-trip is logged as
   * the genuinely new event it is.
   */
  async recordFailure(target: string): Promise<void> {
    if (!WEBHOOK_CB_ENABLED) return;
    try {
      // Reuses the shared INCR + EXPIRE-on-establish Lua so the counter's
      // window mechanics are the same single implementation the org rate
      // limiters use, rather than a second hand-rolled INCR/EXPIRE pair with
      // its own race between the two commands.
      const failures = await debitOrgTokenBucket(this.redis, webhookCircuitBreakerKey(target), 1, Math.ceil(WEBHOOK_CB_WINDOW_MS / 1000));
      if (failures < WEBHOOK_CB_THRESHOLD) return;

      const claimedTrip = await this.redis.set(webhookCircuitBreakerOpenKey(target), '1', 'PX', WEBHOOK_CB_COOLDOWN_MS, 'NX');
      if (claimedTrip !== 'OK') return;

      // Push the counter's expiry out a full window on every trip, so a host
      // that stays down stays in the open → half-open → re-trip cycle instead of
      // falling out of it. Without this the counter would lapse mid-outage, the
      // breaker would silently close, and the host would get another
      // THRESHOLD attempts' worth of hammering before tripping again.
      //
      // This does NOT re-arm on ordinary sub-threshold failures — only on a trip
      // — so the fixed window still rolls for a host that merely fails
      // occasionally, which is the behaviour `debitOrgTokenBucket`'s
      // EXPIRE-on-establish rule exists to give. (The cycle relies on
      // WEBHOOK_CB_COOLDOWN_MS being shorter than WEBHOOK_CB_WINDOW_MS, which the
      // defaults of 5min/10min satisfy: a probe has to happen while the counter
      // is still alive for its failure to re-trip immediately.)
      await this.redis.pexpire(webhookCircuitBreakerKey(target), WEBHOOK_CB_WINDOW_MS);

      this.log.warn(`webhook circuit breaker TRIPPED target=${target} failures=${failures} threshold=${WEBHOOK_CB_THRESHOLD} cooldownMs=${WEBHOOK_CB_COOLDOWN_MS} — deferring deliveries to this host`);
      KFMetrics.webhookCbTripped.add(1, { host: target.slice(target.indexOf(':') + 1) });
    } catch (err) {
      this.log.warn(`webhook circuit breaker failure-record failed target=${target} — breaker degraded (delivering): ${(err as Error).message}`);
    }
  }

  /**
   * Clears both keys — the host answered, so nothing about the previous window
   * of failures should carry forward. Closes a half-open breaker.
   */
  async recordSuccess(target: string): Promise<void> {
    if (!WEBHOOK_CB_ENABLED) return;
    try {
      await this.redis.del(webhookCircuitBreakerKey(target), webhookCircuitBreakerOpenKey(target));
    } catch (err) {
      this.log.warn(`webhook circuit breaker success-clear failed target=${target}: ${(err as Error).message}`);
    }
  }

  /**
   * How long to defer a job that hit an open breaker.
   *
   * At least the full cooldown, plus up to another half of it as jitter. The
   * floor matters: waking before the marker's TTL lapses would only burn
   * another defer cycle. The jitter matters just as much — N jobs deferred at
   * the same instant would otherwise all wake together and stampede the
   * half-open probe, which is the exact herd behaviour the breaker exists to
   * prevent. Spread out, the first one to land does the probing and the rest
   * find either a closed breaker or a freshly re-armed marker.
   */
  cooldownDelayMs(): number {
    return WEBHOOK_CB_COOLDOWN_MS + Math.floor(Math.random() * (WEBHOOK_CB_COOLDOWN_MS / 2));
  }
}
