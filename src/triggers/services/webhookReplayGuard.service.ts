import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { WEBHOOK_REPLAY_PENDING, WEBHOOK_REPLAY_TTL_SECONDS, webhookReplayKey } from './webhookReplay.constants.js';

/** What the winning delivery holds until it releases or commits its identity. */
export interface WebhookReplayHandle {
  readonly key: string;
  readonly ttlMs: number;
}

/**
 * Outcome of {@link WebhookReplayGuardService.claim}.
 *
 *  - `FIRST_SEEN` — this identity has not been seen inside the TTL. The caller
 *    is authorised to continue to the `webhook_deliveries` claim and enqueue,
 *    and MUST eventually call {@link WebhookReplayGuardService.commit} (run
 *    enqueued) or {@link WebhookReplayGuardService.release} (enqueue failed).
 *  - `REPLAY` — the identity is already held. No run may be enqueued. `prior`
 *    carries the earlier delivery's run when it is known; `null` means the
 *    winner is still in flight.
 *  - `DEGRADED` — Redis was unreachable. The caller proceeds as it did before
 *    this guard existed; see the fail-open rationale on the class. It still gets
 *    a handle to commit or release: ioredis does not withdraw a command that
 *    timed out, so the claim may yet be applied once Redis recovers, and with no
 *    one to release it, it would suppress the sender's retry of a failed delivery.
 */
export type WebhookReplayClaim = { outcome: 'FIRST_SEEN'; handle: WebhookReplayHandle } | { outcome: 'REPLAY'; prior: { flowRunId: string; enqueuedAt: Date } | null } | { outcome: 'DEGRADED'; handle: WebhookReplayHandle };

/**
 * Serialised form of a committed identity: the run it produced plus when that
 * run was enqueued, so a later replay can be answered with the same 202
 * envelope the in-window duplicate path returns. `|` is safe as the separator
 * because both halves are machine-generated (a UUID and an ISO-8601 instant).
 */
function encodeCommitted(flowRunId: string, enqueuedAt: Date): string {
  return `${flowRunId}|${enqueuedAt.toISOString()}`;
}

function decodeCommitted(raw: string | null): { flowRunId: string; enqueuedAt: Date } | null {
  if (!raw || raw === WEBHOOK_REPLAY_PENDING) return null;
  const sep = raw.indexOf('|');
  if (sep <= 0) return null;
  const flowRunId = raw.slice(0, sep);
  const enqueuedAt = new Date(raw.slice(sep + 1));
  if (!flowRunId || Number.isNaN(enqueuedAt.getTime())) return null;
  return { flowRunId, enqueuedAt };
}

/**
 * Cross-vendor replay guard for the inbound webhook ingress (MED-3, 2026-08-03
 * trigger-workstream security review).
 *
 * WHAT IT CLOSES
 * --------------
 * Eight of the eleven connector vendors gate on no timestamp at all, and the
 * control their strategy docblocks name as the mitigation — the
 * `webhook_deliveries` `(triggerId, bodyHash)` claim — is bounded by
 * `WEBHOOK_DEDUP_WINDOW_MS` (5 minutes by default). Its own spec pins the
 * consequence: *"same bodyHash but OUTSIDE the dedup window — the stale claim is
 * reclaimed and a new run is enqueued"*. A captured `(body, signature)` pair
 * therefore replayed indefinitely at ≥5-minute intervals, each replay producing
 * a fresh flow run — unbounded repeat execution for side-effecting flows.
 *
 * This guard is a SECOND, longer-lived memory of the same identity, in Redis
 * rather than Postgres so a 15-minute-plus window costs no table growth. It sits
 * at the ingress chokepoint, which is what makes it vendor-agnostic: every
 * strategy — including ones added after this file — inherits it without an edit,
 * and there is no per-vendor arm that can be forgotten.
 *
 * WHY IT DOES NOT REPLACE THE DATABASE CLAIM
 * ------------------------------------------
 * The `webhook_deliveries` claim stays the arbiter of whether a run is enqueued.
 * It is the one that is transactional with the audit row, that expresses the
 * in-flight state a concurrent duplicate must wait on, and that keeps working
 * when Redis is down. This guard runs BEFORE it and only ever subtracts
 * deliveries the database would have let through.
 *
 * FAIL-OPEN ON REDIS UNAVAILABILITY — DELIBERATE
 * ----------------------------------------------
 * Every Redis error degrades to `DEGRADED` and the delivery proceeds on the
 * pre-existing database-claim behaviour. It does NOT 500. Two reasons:
 *
 *  1. This route is the customer's inbound data path and its callers are third
 *     parties, not humans. Vendors interpret sustained non-2xx as a broken
 *     endpoint and disable the subscription outright (Shopify removes a webhook
 *     after 8 consecutive failures) — a Redis blip would turn into customer
 *     integrations that stay dead after Redis recovers.
 *  2. Failing closed here would not buy the corresponding security: the
 *     database claim is untouched by a Redis outage, so degrading loses only the
 *     EXTENDED window, never dedup altogether. The exposure during an outage is
 *     exactly the pre-MED-3 behaviour, which is the honest floor.
 *
 * That trade is the opposite of `WebhookRateLimitGuard`'s per-IP layer, which
 * fails closed — and correctly so: that layer is the only barrier against an
 * unauthenticated flood, whereas this one is a second layer over a first that
 * survives the outage. `kf.webhook_replay.degraded_total` makes a sustained
 * outage alertable rather than silent.
 *
 * ORDERING NOTE: `claim()` runs only AFTER signature verification, so an
 * unauthenticated caller can neither consume Redis memory here nor poison an
 * identity it did not sign.
 */
@Injectable()
export class WebhookReplayGuardService {
  private readonly logger = new Logger(WebhookReplayGuardService.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Reserve this delivery identity, or report that it has already been seen.
   *
   * `replayWindowSeconds` is the trigger's configured signature timestamp
   * tolerance; the identity is remembered for at least that long so there is no
   * gap between "the strategy still accepts this timestamp" and "the guard still
   * remembers this delivery".
   */
  async claim(args: { triggerId: string; bodyHash: string; replayWindowSeconds: number }): Promise<WebhookReplayClaim> {
    const key = webhookReplayKey(args.triggerId, args.bodyHash);
    const ttlSeconds = Math.max(WEBHOOK_REPLAY_TTL_SECONDS, Number.isFinite(args.replayWindowSeconds) ? Math.ceil(args.replayWindowSeconds) : 0);
    const ttlMs = ttlSeconds * 1000;

    try {
      const set = await this.redis.set(key, WEBHOOK_REPLAY_PENDING, 'PX', ttlMs, 'NX');
      if (set === 'OK') return { outcome: 'FIRST_SEEN', handle: { key, ttlMs } };

      // Lost the race or the identity is simply already known. Read the holder's
      // value so a repeat can be answered with the run it produced rather than a
      // bare rejection — the winner may have committed between our SET and this
      // GET, which is exactly the outcome we want to observe.
      const held = await this.redis.get(key);
      return { outcome: 'REPLAY', prior: decodeCommitted(held) };
    } catch (err) {
      KFMetrics.webhookReplayDegraded.add(1);
      this.logger.warn(`Webhook replay guard Redis error — degrading to the database dedup claim alone: ${(err as Error).message}`, { triggerId: args.triggerId });
      return { outcome: 'DEGRADED', handle: { key, ttlMs } };
    }
  }

  /**
   * Record the run this identity produced, so a later replay inside the TTL is
   * answered with the original run instead of a bare conflict.
   *
   * Re-sets the TTL rather than using `KEEPTTL`: the difference is the few
   * milliseconds spent inside `enqueue()`, and it keeps the command to the one
   * `SET` overload every supported Redis version implements. `XX` so a commit
   * whose key has already expired does not resurrect it.
   */
  async commit(handle: WebhookReplayHandle, flowRunId: string, enqueuedAt: Date): Promise<void> {
    try {
      await this.redis.set(handle.key, encodeCommitted(flowRunId, enqueuedAt), 'PX', handle.ttlMs, 'XX');
    } catch (err) {
      // Logged, never thrown: the run is already enqueued. The cost of a lost
      // commit is that a replay inside the TTL is answered as in-flight (409)
      // instead of with the prior run id — the run is still suppressed, which is
      // the property that matters.
      this.logger.warn(`Webhook replay guard failed to record run ${flowRunId} against its delivery identity: ${(err as Error).message}`);
    }
  }

  /**
   * Give up an identity whose enqueue failed, so the sender's retry is not
   * suppressed for the whole TTL by a run that never existed. Mirrors
   * `WebhookDeliveryService.releaseClaim`'s reason for existing (SVC-BUG-302).
   */
  async release(handle: WebhookReplayHandle): Promise<void> {
    try {
      await this.redis.del(handle.key);
    } catch (err) {
      this.logger.warn(`Webhook replay guard failed to release a delivery identity — retries of this body are suppressed until its TTL elapses: ${(err as Error).message}`);
    }
  }
}
