import { requirePosIntEnv } from '../config/requirePosIntEnv.js';

/**
 * Redis key prefix for every per-scope live-SSE-connection ZSET (ADR 2026-08-02
 * §2.3 / B3). Members are per-connection ids; scores are the epoch-ms of each
 * connection's last heartbeat.
 *
 * Env-overridable per the workspace rule that no Redis key is a bare literal
 * (`feedback_redis-key-constants-never-hardcoded`), which also lets a dev box
 * sharing one Redis with a colleague isolate its traffic.
 */
export const SSE_SLOTS_KEY_PREFIX = process.env.KF_SSE_SLOTS_KEY_PREFIX ?? 'kf:sse:slots:';

/**
 * Per-org key for browser run-event streams (`GET /organizations/:orgId/runs/:id/events`).
 *
 * Deliberately a DIFFERENT key namespace from {@link agentSseSlotsKey} even
 * though both default to `SSE_PER_ORG_LIMIT=50`. They bound different
 * resources — browser tabs watching runs vs. on-prem agent processes holding a
 * dispatch channel — and were two independent counters before this change.
 * Merging them into one ZSET would let an org's agent fleet consume its
 * operators' run-viewing budget, which is a behaviour change beyond the
 * accounting swap this step is scoped to.
 */
export function runEventsSseSlotsKey(orgId: string): string {
  return `${SSE_SLOTS_KEY_PREFIX}run-events:org:${orgId}`;
}

/** Per-org key for on-prem agent dispatch streams (`GET /agent/stream`). */
export function agentSseSlotsKey(orgId: string): string {
  return `${SSE_SLOTS_KEY_PREFIX}agent:org:${orgId}`;
}

/**
 * Per-org ZSET of when each on-prem agent was last heard from. Unlike
 * {@link agentSseSlotsKey}, a disconnect does NOT remove the member: this answers
 * "for how long has the agent been gone", which the slot set cannot. (svc-002-03)
 */
export function agentLastSeenKey(orgId: string): string {
  return `${SSE_SLOTS_KEY_PREFIX}agent-last-seen:org:${orgId}`;
}

/** Per-USER key for the platform event-log tail (`GET /admin/platform/event-log/stream`). */
export function platformEventLogSseSlotsKey(userId: string): string {
  return `${SSE_SLOTS_KEY_PREFIX}event-log:user:${userId}`;
}

/**
 * Expected heartbeat cadence of an SSE connection holding a slot.
 *
 * All three B3 surfaces already tick at ≤30 s on their own: `runEvents`'
 * read loop is bounded by its 30 s `XREAD BLOCK`, the agent stream writes a
 * `: ping` every 30 s, and the event-log tail writes a `: keepalive` every
 * 25 s. Slot refreshes ride those existing ticks rather than adding a timer.
 */
export const SSE_SLOT_HEARTBEAT_MS = requirePosIntEnv('SSE_SLOT_HEARTBEAT_MS', process.env['SSE_SLOT_HEARTBEAT_MS'], 30_000, 1_000);

/**
 * How long a slot survives without a heartbeat before another pod's `admit()`
 * prunes it. 3× the cadence tolerates two missed ticks (a GC pause, a slow
 * Redis round trip) before a genuinely-live connection is treated as dead.
 *
 * This is the self-healing mechanism: a pod that is SIGKILLed mid-stream (every
 * rolling deploy) never runs its release path, so its slots must age out on
 * their own — the reference implementation this ports from
 * (`sse-gateway`'s `OrgSlotAccountingService`) was written precisely because a
 * plain Redis INCR/DECR counter leaked a slot per crashed connection and
 * compounded across deploys until legitimate clients started getting 429s.
 */
export const SSE_SLOT_STALE_AFTER_MS = SSE_SLOT_HEARTBEAT_MS * 3;

/**
 * Safety-net TTL on the whole ZSET key: pure memory GC for a scope that goes
 * fully idle (no admit/touch calls at all). It is NOT the correctness
 * mechanism — the per-member score-based pruning in `admit()` is — so a
 * generous value is fine.
 */
export const SSE_SLOT_KEY_SAFETY_TTL_SECONDS = 60 * 60;

/**
 * TTL of a last-seen ZSET, refreshed by every write AND read. Losing the key is
 * safe: the reader then starts the absence clock over, which only delays.
 */
export const LAST_SEEN_KEY_TTL_SECONDS = 24 * 60 * 60;
