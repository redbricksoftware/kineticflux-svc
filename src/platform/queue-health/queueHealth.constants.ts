import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Redis key holding the queue-health poller's latest snapshot (ADR 2026-08-02,
 * §2.3 / P3).
 *
 * The snapshot used to live in a process-local field on `QueueHealthState`,
 * written only by the pod holding the sticky `queue-health:poller-leader` lock.
 * That made the *poll fallback itself* pod-local: `GET /admin/platform/queue-health`
 * served from a cache that, on any non-leader pod, was permanently `null` — so
 * every such request fell through to a synchronous rebuild, and the surface had
 * no working fallback behind its (also pod-local) SSE stream. Moving it to Redis
 * is the one part of P3 that needed more than a fan-out channel.
 *
 * Env-overridable per the workspace rule that no Redis key is a bare literal
 * (`feedback_redis-key-constants-never-hardcoded`).
 */
export const QUEUE_HEALTH_SNAPSHOT_REDIS_KEY = process.env.KF_QUEUE_HEALTH_SNAPSHOT_KEY ?? 'kf:queue-health:snapshot';

/**
 * Expiry on the cached snapshot, in seconds.
 *
 * The poller re-writes it every 5 s, so a live cluster refreshes this ~12× per
 * TTL. The TTL exists for the case where NO pod is polling any more (leader
 * crashed and no peer took over, scheduler wedged, Redis retained a snapshot
 * across a full svc outage): rather than serving an arbitrarily old snapshot as
 * if it were current, the key lapses and the controller falls back to its
 * existing cold path — a bounded (≤3 s per probe) synchronous rebuild. The
 * pod-local field it replaces had no expiry at all and would serve a stale
 * snapshot indefinitely.
 */
export const QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS = requirePosIntEnv('KF_QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS', process.env['KF_QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS'], 60, 5);
