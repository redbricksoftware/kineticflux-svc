import { requirePosIntEnv } from '../config/requirePosIntEnv.js';

/**
 * DI token for the fan-out bus's dedicated PUBLISH connection.
 *
 * Separate from `SHARED_REDIS_CLIENT` for the same reason the run-events
 * pipeline keeps `PUBLISH_REDIS_CLIENT` separate from `STREAM_REDIS_CLIENT`:
 * its partner subscribe connection cannot issue ordinary commands, so the two
 * halves can never be the same client, and pairing the publisher with a
 * general-purpose client would let a slow unrelated command head-of-line-block
 * an event push.
 */
export const FANOUT_PUBLISH_REDIS_CLIENT = Symbol('FANOUT_PUBLISH_REDIS_CLIENT');

/**
 * DI token for the fan-out bus's dedicated SUBSCRIBE connection — ONE per pod,
 * multiplexed across every channel any surface subscribes to.
 *
 * A Redis connection in subscribe mode CANNOT issue any other command, so this
 * must never be `SHARED_REDIS_CLIENT` (which backs the throttler storage and
 * the leader lock). Unlike `RUN_SUBSCRIBE_REDIS_FACTORY` — which hands out a
 * dedicated short-lived connection per wait because two waits on the same run
 * would clobber each other's `unsubscribe(channel)` — the bus owns the
 * channel↔handler bookkeeping itself and refcounts subscribers per channel, so
 * one long-lived multiplexed connection is safe and is what keeps a pod at +1
 * connection regardless of how many users have a bell stream open.
 */
export const FANOUT_SUBSCRIBE_REDIS_CLIENT = Symbol('FANOUT_SUBSCRIBE_REDIS_CLIENT');

/**
 * Connection string for BOTH fan-out clients.
 *
 * Read through a single function so publisher and subscriber can never resolve
 * to different instances — the failure that would produce is silent (every
 * publish succeeds, no pod ever receives) and is exactly the hazard called out
 * in `runSubscribe.provider.ts`. `FANOUT_REDIS_URL` exists so ops can move this
 * traffic off the shared Redis later without touching code; unset (the normal
 * case) it rides the same instance as every other svc Redis client.
 */
export function fanoutRedisUrl(): string {
  return process.env.FANOUT_REDIS_URL?.trim() || (process.env.REDIS_URL ?? 'redis://localhost:6379');
}

/**
 * Hard ceiling on a single published message. Redis itself would accept far
 * more (`proto-max-bulk-len` defaults to 512 MB), which is the problem: one
 * pathological payload would be materialised in every pod's subscribe buffer
 * simultaneously. Both current producers are already bounded upstream
 * (`applySizeCap` on event-log payloads, short notification bodies), so
 * exceeding this indicates a bug and the message is dropped with a warning
 * rather than fanned out.
 */
export const FANOUT_MAX_PAYLOAD_BYTES = requirePosIntEnv('KF_FANOUT_MAX_PAYLOAD_BYTES', process.env['KF_FANOUT_MAX_PAYLOAD_BYTES'], 256 * 1024, 1024);

/**
 * Per-user notification channel prefix (P1, notification bell). Per-user rather
 * than a single broadcast channel so delivery is O(1) — a pod only receives
 * messages for users who actually hold an open stream against it.
 *
 * Env-overridable per the workspace rule that no Redis key is a bare literal
 * (`feedback_redis-key-constants-never-hardcoded`), which also lets a dev box
 * sharing one Redis with a colleague isolate its traffic.
 */
export const NOTIFICATION_FANOUT_CHANNEL_PREFIX = process.env.KF_NOTIFICATION_FANOUT_CHANNEL_PREFIX ?? 'kf:notify:';

/** Channel carrying `notification.created` frames for a single recipient. */
export function notificationFanoutChannel(userId: string): string {
  return `${NOTIFICATION_FANOUT_CHANNEL_PREFIX}${userId}`;
}

/**
 * Single channel carrying every persisted platform event-log row (P5).
 *
 * One channel rather than per-filter channels because the tail's filters are
 * arbitrary client-supplied predicates (eventName globs, org, actor, redaction
 * status) — each pod applies its own predicates locally against the full feed,
 * which is what keeps the SSE wire format and the controller's `buildPredicate`
 * untouched.
 */
export const PLATFORM_EVENT_LOG_FANOUT_CHANNEL = process.env.KF_PLATFORM_EVENT_LOG_FANOUT_CHANNEL ?? 'kf:platform-event-log';

/**
 * Single channel carrying platform health transitions (P2).
 *
 * Produced only by the leader-elected `HealthPoller` → `HealthTransitionWriter`,
 * so exactly one pod publishes; every pod subscribes because any pod may be
 * serving `/admin/platform/health/events`. One channel is right here — the
 * surface has no per-client filtering, and transitions fire only on an actual
 * status flip.
 */
export const HEALTH_TRANSITIONS_FANOUT_CHANNEL = process.env.KF_HEALTH_TRANSITIONS_FANOUT_CHANNEL ?? 'kf:health:transitions';

/**
 * Single channel carrying queue-health snapshots + worker online/offline
 * transitions (P3). Same producer shape as {@link HEALTH_TRANSITIONS_FANOUT_CHANNEL}
 * — one leader-elected poller publishes, every pod subscribes.
 */
export const QUEUE_HEALTH_FANOUT_CHANNEL = process.env.KF_QUEUE_HEALTH_FANOUT_CHANNEL ?? 'kf:queue-health:events';

/**
 * Per-org org-vault operation channel prefix (P4).
 *
 * Per-org rather than one broadcast channel because the surface is tenant-scoped
 * (`MANAGE_ORG_VAULT` on `:orgId`): a pod only ever receives frames for orgs that
 * actually have a vault wizard attached to it, and an org's rotation traffic is
 * never parsed by a pod serving a different tenant.
 */
export const VAULT_FANOUT_CHANNEL_PREFIX = process.env.KF_VAULT_FANOUT_CHANNEL_PREFIX ?? 'kf:vault:';

/**
 * Tells every instance to drop the key and plaintext it holds for an
 * organization whose vault was just locked. Only a hint: the lock itself is
 * enforced from Postgres (see VaultLockService).
 */
export const VAULT_LOCK_FANOUT_CHANNEL = process.env.KF_VAULT_LOCK_FANOUT_CHANNEL ?? 'kf:vault-lock';

/** Channel carrying vault lifecycle events for a single organization. */
export function vaultFanoutChannel(orgId: string): string {
  return `${VAULT_FANOUT_CHANNEL_PREFIX}${orgId}`;
}
