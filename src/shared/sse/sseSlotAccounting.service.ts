import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from '../shared.constants.js';
import { LAST_SEEN_KEY_TTL_SECONDS, SSE_SLOT_KEY_SAFETY_TTL_SECONDS, SSE_SLOT_STALE_AFTER_MS } from './sseSlots.constants.js';

export interface SlotAdmission {
  admitted: boolean;
  /** Live-connection count for the scope after admission; `-1` when Redis was unreadable (fail-open). */
  count: number;
}

/** Which connection holds the slot of each id, for the scopes whose id outlives a connection. */
const ownersKey = (key: string) => `${key}:owners`;

/** KEYS: the slots, their owners. ARGV: the id, the connection. */
export const RELEASE_AS_OWNER_LUA = `
local owner = redis.call('HGET', KEYS[2], ARGV[1])
if owner and owner ~= ARGV[2] then return 0 end
redis.call('HDEL', KEYS[2], ARGV[1])
return redis.call('ZREM', KEYS[1], ARGV[1])`;

/**
 * Cluster-global accounting for svc's per-scope concurrent-SSE-connection caps
 * (ADR 2026-08-02 §2.3, step B3).
 *
 * The problem it solves: `runEvents`, `agentDispatcher` and
 * `platformEventLogStream` each enforced their cap against a process-local
 * counter, so the effective cluster cap was N × the configured value (N × 50
 * run-event streams per org, N × 3 event-log tails per user). A cap that scales
 * with replica count is not a cap.
 *
 * Ported from `../sse-gateway`'s `OrgSlotAccountingService` (SSE-PERF-001),
 * generalised over the scope key so one service backs an org-scoped and a
 * user-scoped cap. The design is that implementation's, and so is the reason
 * for it:
 *
 *   - Each live connection is a member of a per-scope Redis ZSET, keyed by a
 *     per-connection id, scored by the epoch-ms of its last heartbeat.
 *   - `admit()` first prunes members older than {@link SSE_SLOT_STALE_AFTER_MS},
 *     then adds the new id if the resulting cardinality is within the cap. The
 *     prune is what makes this self-healing: a pod SIGKILLed mid-stream (every
 *     rolling deploy) never runs its release path, and a plain INCR/DECR
 *     counter would leak one slot per lost connection and compound across
 *     deploys until legitimate clients started getting spurious 429s. Pruning
 *     as a side effect of the NEXT admission for that scope — from ANY pod —
 *     needs no reconciler process and behaves identically at one pod or twenty.
 *   - `touch()` rides each surface's EXISTING heartbeat tick, so a genuinely
 *     live connection never ages out; only a dead one does, within
 *     `SSE_SLOT_STALE_AFTER_MS` rather than the key's 1 h safety TTL.
 *   - `release()` is a `ZREM` of a specific member: idempotent, never negative.
 *     That structurally rules out the double-decrement bug class a raw counter
 *     is exposed to.
 *   - An agent keeps its id when it connects again, often to another pod and
 *     before the old one sees the old socket close. Such a caller names itself
 *     as `owner`, and its release leaves a slot alone that a later connection
 *     took over. (svc-104-04)
 *
 * **Fail-open on Redis errors, by design.** Every call site keeps its
 * process-local counter as a second, always-enforced bound, so a Redis outage
 * degrades these caps to exactly their pre-B3 per-pod behaviour rather than
 * either blocking every connect (fail-closed) or removing the bound entirely.
 * Same posture as `RedisFanoutBus`: Redis is a dependency for *correctness of
 * the cluster-wide number*, never for liveness of the surface. These caps are
 * resource-exhaustion controls; the security boundary is the guard stack on the
 * route, which is untouched.
 */
@Injectable()
export class SseSlotAccountingService {
  private readonly logger = new Logger(SseSlotAccountingService.name);

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Claim a slot under `key` for `connId`, enforcing `limit` cluster-wide.
   *
   * Never throws: an unreachable or erroring Redis returns
   * `{ admitted: true, count: -1 }` so the caller falls back to its local bound.
   */
  async admit(key: string, connId: string, limit: number, owner?: string): Promise<SlotAdmission> {
    const now = Date.now();
    const staleBefore = now - SSE_SLOT_STALE_AFTER_MS;
    try {
      const multi = this.redis.multi().zremrangebyscore(key, '-inf', staleBefore).zadd(key, now, connId).zcard(key).expire(key, SSE_SLOT_KEY_SAFETY_TTL_SECONDS);
      if (owner) multi.hset(ownersKey(key), connId, owner).expire(ownersKey(key), SSE_SLOT_KEY_SAFETY_TTL_SECONDS);
      const execResult = await multi.exec();

      // exec() resolves to null when the MULTI was discarded, and each entry is
      // an [err, value] pair — a per-command error inside a successful MULTI
      // does NOT reject. Treat an unreadable ZCARD as "Redis unusable" and
      // fail open rather than reading `undefined` as a count of zero.
      const cardEntry = execResult?.[2];
      if (!cardEntry || cardEntry[0] !== null) {
        this.logger.warn('SSE slot admission: ZCARD unreadable — cluster-wide cap not applied for this connection', { key });
        return { admitted: true, count: -1 };
      }

      const count = Number(cardEntry[1] ?? 0);
      if (count > limit) {
        // Undo our own ZADD so a rejected connection does not hold a slot it
        // was never granted. Best-effort: a failure here just means the member
        // ages out after SSE_SLOT_STALE_AFTER_MS with no heartbeat.
        await this.release(key, connId, owner);
        return { admitted: false, count: limit };
      }
      return { admitted: true, count };
    } catch (err) {
      this.logger.warn('SSE slot admission failed — cluster-wide cap not applied for this connection', { key, err: String(err) });
      return { admitted: true, count: -1 };
    }
  }

  /**
   * Refresh this connection's liveness score. Never throws — a missed touch
   * only makes the connection age out sooner than intended; it must never crash
   * or tear down an otherwise-healthy stream.
   */
  async touch(key: string, connId: string, owner?: string): Promise<void> {
    try {
      const multi = this.redis.multi().zadd(key, Date.now(), connId).expire(key, SSE_SLOT_KEY_SAFETY_TTL_SECONDS);
      if (owner) multi.hsetnx(ownersKey(key), connId, owner).expire(ownersKey(key), SSE_SLOT_KEY_SAFETY_TTL_SECONDS);
      await multi.exec();
    } catch (err) {
      this.logger.warn('SSE slot heartbeat refresh failed', { key, err: String(err) });
    }
  }

  /**
   * The set of connection ids under `key` whose last heartbeat is recent enough
   * to count as live (same staleness bound `admit()` prunes on).
   *
   * This is the READ side of the same accounting: it answers "is this connection
   * held by ANY pod in the cluster?", which a process-local map cannot. The
   * agent dispatcher's offline sweep needs exactly that — see
   * `AgentDispatcherService.sweepOfflineRuns`.
   *
   * Returns `null` — never `[]` — when Redis is unreadable, so a caller whose
   * safe direction is "do nothing" can tell "no live connections" apart from
   * "liveness unknown". Both `admit()`'s fail-open and this fail-*unknown* keep
   * the same rule: a Redis blip must never be silently read as a fact.
   *
   * Read-only by design (no prune): pruning is `admit()`'s job, and a sweep that
   * runs on every pod should not mutate shared accounting state.
   */
  async liveMembers(key: string): Promise<Set<string> | null> {
    try {
      const members = await this.redis.zrangebyscore(key, Date.now() - SSE_SLOT_STALE_AFTER_MS, '+inf');
      return new Set(members);
    } catch (err) {
      this.logger.warn('SSE slot liveness read failed — cluster-wide connection state is unknown', { key, err: String(err) });
      return null;
    }
  }

  /**
   * Note that `id` was heard from just now. Kept apart from the slot, which a
   * disconnect removes, so that {@link lastSeen} can tell how long it has been
   * gone. Never throws: a missed note is made up for by the next one.
   */
  async recordSeen(key: string, id: string): Promise<void> {
    try {
      await this.redis.multi().zadd(key, Date.now(), id).expire(key, LAST_SEEN_KEY_TTL_SECONDS).exec();
    } catch (err) {
      this.logger.warn('last-seen write failed', { key, err: String(err) });
    }
  }

  /**
   * When each of `ids` was last heard from (epoch ms).
   *
   * An id with no record is recorded as seen NOW (`NX`, so a later call does not
   * move it): its absence is then measured from the first time anyone asked. That
   * neither calls an unknown agent long gone nor waits for it forever.
   *
   * Returns `null` when Redis is unreadable, like {@link liveMembers}.
   */
  async lastSeen(key: string, ids: readonly string[]): Promise<Map<string, number> | null> {
    if (ids.length === 0) return new Map();
    try {
      const now = Date.now();
      const multi = this.redis.multi();
      for (const id of ids) multi.zadd(key, 'NX', now, id).zscore(key, id);
      const results = await multi.expire(key, LAST_SEEN_KEY_TTL_SECONDS).exec();
      const seen = new Map<string, number>();
      for (const [i, id] of ids.entries()) {
        // Two replies per id; the score is the second.
        const entry = results?.[i * 2 + 1];
        const score = entry && entry[0] === null && entry[1] !== null ? Number(entry[1]) : NaN;
        if (!Number.isFinite(score)) throw new Error(`no score for ${id}`);
        seen.set(id, score);
      }
      return seen;
    } catch (err) {
      this.logger.warn('last-seen read failed', { key, err: String(err) });
      return null;
    }
  }

  /**
   * Drop this connection's slot. Idempotent (`ZREM` of an absent member is a
   * no-op), and swallows errors: every call site runs this from a `finally` or
   * a socket `close` handler where a rejection would either mask the real
   * teardown or surface as an unhandled rejection. A release that fails leaves
   * the member to age out via the staleness prune.
   */
  async release(key: string, connId: string, owner?: string): Promise<void> {
    try {
      if (owner) await this.redis.eval(RELEASE_AS_OWNER_LUA, 2, key, ownersKey(key), connId, owner);
      else await this.redis.zrem(key, connId);
    } catch (err) {
      this.logger.warn('SSE slot release failed — slot will age out via staleness prune', { key, err: String(err) });
    }
  }
}
