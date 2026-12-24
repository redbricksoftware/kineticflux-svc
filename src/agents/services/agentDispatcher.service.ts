// svc/src/agents/services/agentDispatcher.service.ts
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { DataSource, In, Repository } from 'typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { runEnded } from '../../runs/runTerminalEvent.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';
import { FLOW_NOT_DELETED } from '../../runs/services/runsOfDeletedFlows.js';
import { PLATFORM_INCIDENT_RUN_ERROR } from '../../runs/platformIncidentError.util.js';
import type { Response } from 'express';
import type { Pool, PoolClient, Notification } from 'pg';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { agentLastSeenKey, agentSseSlotsKey, SSE_SLOT_STALE_AFTER_MS } from '../../shared/sse/sseSlots.constants.js';
import { AGENT_CHANGES_CHANNEL, REDIS_AGENT_CHANGES_CHANNEL, type AgentChange, announceAgentChange, parseAgentChange } from '../agentChanges.js';
import { AgentAuthService } from './agentAuth.service.js';
import { buildRunAssignedPayload, RUN_ASSIGNED_EVENT } from './runAssigned.payload.js';

export const AGENT_CHANGES_REDIS_SUB_FACTORY = 'AGENT_CHANGES_REDIS_SUB_FACTORY';

// Number(env)-fail-open sweep: `parseInt(env ?? default, 10)` fails OPEN — a
// typo yields NaN, silently disabling the LISTEN-reconnect sweep cadence.
// Refuse to boot on a bad operator-set value instead.
const SWEEP_INTERVAL_S = requirePosIntEnv('WORKER_AGENT_SWEEP_INTERVAL_S', process.env.WORKER_AGENT_SWEEP_INTERVAL_S, 30);
// Read as a getter so test environments can override WORKER_AGENT_OFFLINE_TIMEOUT_S
// before the suite boots (the module-level const would be frozen at import time under ESM).
function getOfflineTimeoutS(): number {
  return requirePosIntEnv('WORKER_AGENT_OFFLINE_TIMEOUT_S', process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S, 300);
}

// svc-01-F3: per-org SSE connection cap (default matches .env.example value).
// ADR 2026-08-02 B3: enforced cluster-wide via SseSlotAccountingService; the
// local `agentOrg` count below is retained as the fail-open floor.
//
// Uses the same throwing helper as the two knobs above (it used to be a
// `parseInt(... ?? '50')` with a silent fallback, i.e. exactly the fail-open
// pattern this file's header condemns). `onModuleInit` reads it once so a
// malformed operator value refuses to BOOT rather than surfacing as a 500 on
// the first agent connect.
function getSsePerOrgLimit(): number {
  return requirePosIntEnv('SSE_PER_ORG_LIMIT', process.env.SSE_PER_ORG_LIMIT, 50);
}

// svc-01-F4: backoff delays (ms) for LISTEN reconnect attempts.
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** Clamp reconnect attempt index to the last delay in the backoff array. */
function reconnectDelayMs(attempt: number): number {
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

/**
 * How long a dispatched run holds a concurrency slot on trust alone.
 *
 * Past this window the in-flight entry must be corroborated by the RUN's own
 * state (`status = RUNNING`, i.e. the agent claimed it) or it is released. One
 * window covers two otherwise-separate hazards:
 *
 *  - **Read-replica lag**: a run dispatched moments ago may not be visible on
 *    the replica yet, so reconciling immediately would free a slot that is
 *    legitimately held.
 *  - **An unacknowledged dispatch**: if the `run-assigned` frame is lost (or the
 *    agent drops it), the run stays QUEUED forever and would otherwise pin a
 *    slot for the lifetime of the connection. Releasing lets the pending sweep
 *    re-dispatch it, which re-claims the slot — so a genuinely-pending run
 *    oscillates rather than leaking.
 *
 * 60 s is 2× the default sweep cadence: long enough that an agent which
 * received the assignment has certainly POSTed `/start`, short enough that a
 * lost dispatch does not idle real capacity.
 */
const INFLIGHT_ACK_GRACE_MS = 60_000;

/**
 * After a failed cluster-liveness read, how long the offline sweep stays
 * disarmed once Redis answers again.
 *
 * `admit()` is deliberately fail-OPEN, so an agent that connects during a Redis
 * outage is admitted WITHOUT a ZSET member. The moment Redis recovers, that
 * healthy agent looks offline until its next 30 s keepalive `touch()` re-adds
 * it. Waiting one full staleness window (3 heartbeats) before trusting the ZSET
 * again guarantees every live agent has had the chance to re-register before we
 * fail any of its runs.
 */
const CLUSTER_LIVENESS_RECOVERY_MS = SSE_SLOT_STALE_AFTER_MS;

/** Per-agent dispatch concurrency: which runs this pod has pushed, and when. */
interface AgentSlots {
  max: number;
  /** flowRunId → epoch-ms of the dispatch that claimed the slot. */
  inFlight: Map<string, number>;
}

@Injectable()
export class AgentDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentDispatcherService.name);

  /** One SSE Response per connected agent */
  private readonly connections = new Map<string, Response>();

  /** Names each connection as the owner of its cluster-wide slot. */
  private readonly connIds = new Map<string, string>();

  /** orgId for each connected agentId (for per-org cap accounting) */
  private readonly agentOrg = new Map<string, string>();

  /**
   * Concurrency tracking per agent.
   *
   * PER-RUN, not a bare counter (svc-10-F4). A counter counts dispatch
   * ATTEMPTS: the NOTIFY handler and a replica-lagged sweep tick can both
   * dispatch the same QUEUED run, incrementing twice, while the run's single
   * terminal event releases once — a slot leaked until the agent reconnects.
   * Keying on flowRunId makes both claim and release idempotent by
   * construction, and gives {@link reconcileInFlight} something it can check
   * against the authoritative FlowRun rows.
   */
  private readonly slots = new Map<string, AgentSlots>();

  private sweepTimer?: ReturnType<typeof setInterval>;
  private pgClient?: PoolClient; // raw pg client from the DataSource driver pool
  private redisSub?: Redis; // dedicated Redis Pub/Sub subscriber for agent changes

  // svc-01-F4: track reconnect state so we can back off and stop retrying after module destroy.
  private listenerDestroyed = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  // svc-01-F5: re-entrancy guard — a slow sweep must not overlap the next tick.
  private sweepInProgress = false;

  /**
   * Epoch-ms until which the offline sweep refuses to fail runs because
   * cluster-wide connection state was recently unreadable. See
   * {@link CLUSTER_LIVENESS_RECOVERY_MS}.
   */
  private clusterLivenessDegradedUntilMs = 0;

  constructor(
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
    // NOT `slots` — that name is already taken by the per-agent dispatch
    // concurrency map above, which is an unrelated bound (runs in flight per
    // agent, not SSE connections per org).
    private readonly sseSlots: SseSlotAccountingService,
    private readonly auth: AgentAuthService,
    @Optional() @Inject(AGENT_CHANGES_REDIS_SUB_FACTORY) private readonly redisSubFactory?: () => Redis,
  ) {}

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async onModuleInit(): Promise<void> {
    // Fail-closed config check at BOOT (svc-10-F7): getSsePerOrgLimit throws on a
    // malformed operator value, and the first agent connect is far too late to
    // find out.
    getSsePerOrgLimit();
    await this.startListener();
    this.startRedisAgentChangesListener();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_S * 1000);
  }

  onModuleDestroy(): void {
    // svc-01-F4: stop any pending reconnect timer before releasing the client.
    this.listenerDestroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.pgClient) {
      this.disposeListenerClient(this.pgClient);
      this.pgClient = undefined;
    }
    if (this.redisSub) {
      this.redisSub.removeAllListeners();
      this.redisSub.disconnect();
      this.redisSub = undefined;
    }
  }

  private startRedisAgentChangesListener(): void {
    if (!this.redisSubFactory) return;
    try {
      const sub = this.redisSubFactory();
      this.redisSub = sub;
      sub.on('error', (err: Error) => {
        this.logger.warn(`agent_changes redis subscriber error: ${err.message}`);
      });
      sub.on('ready', () => {
        this.auth.invalidateAll();
      });
      sub.on('message', (channel: string, payload: string) => {
        if (channel === REDIS_AGENT_CHANGES_CHANNEL) {
          this.onAgentChange(parseAgentChange(payload));
        }
      });
      void sub.subscribe(REDIS_AGENT_CHANGES_CHANNEL).catch((err: unknown) => {
        this.logger.warn(`Failed to subscribe to ${REDIS_AGENT_CHANGES_CHANNEL}: ${err instanceof Error ? err.message : String(err)}`);
      });
    } catch (err) {
      this.logger.warn(`Failed to initialize agent_changes redis subscriber: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Connection management
  // ---------------------------------------------------------------------------

  /**
   * Register an agent SSE connection.
   *
   * svc-01-F3: enforce a per-org cap (SSE_PER_ORG_LIMIT env, default 50) so a
   * compromised or looping agent cannot exhaust svc sockets. A new connection
   * that would push the org over the limit is ended immediately and not registered.
   * The H45 overwrite logic still applies within the limit: a re-connecting agent
   * (same agentId, different Response) replaces its own prior entry.
   *
   * ADR 2026-08-02 B3: the cap is now cluster-wide. The ZSET member is the
   * **agentId**, not a per-connection id — which is what reproduces the local
   * rule that a reconnecting agent replaces its own entry rather than adding
   * one: `ZADD` of an existing member updates its score and leaves `ZCARD`
   * unchanged, so a reconnect within the cap is always admitted. The local
   * count above it is retained as the fail-open floor for a Redis outage.
   *
   * Returns `true` if the connection was registered, `false` if rejected by the cap.
   */
  async registerConnection(agentId: string, organizationId: string, runsMaxConcurrent: number, res: Response): Promise<boolean> {
    const limit = getSsePerOrgLimit();

    // Count active connections for this org (excluding a prior entry for the same agentId
    // — that will be replaced, not added).
    const orgConnectionCount = [...this.agentOrg.entries()].filter(([id, oid]) => oid === organizationId && id !== agentId).length;

    if (orgConnectionCount >= limit) {
      this.logger.warn(`SSE connection cap reached for org ${organizationId} (limit=${limit}); rejecting new connection for agent ${agentId}`);
      try {
        res.end();
      } catch {
        // socket may already be gone
      }
      return false;
    }

    // agdisp-1: OPTIMISTIC CLAIM. The floor count above and the `agentOrg` write
    // that used to sit at the end of this method straddled the `admit()` await,
    // so two concurrent same-org connects for DIFFERENT agentIds both read the
    // pre-write count and both passed a floor that admits only one. Since
    // `admit()` fail-OPENs during a Redis outage, that local floor is the sole
    // guard then — and the race defeated it. Claim this agent's `agentOrg` slot
    // NOW, in the same synchronous tick as the count (JS is single-threaded, so
    // nothing interleaves before the first await), so a concurrent registration
    // counts it. Roll the claim back on any downstream rejection or failure; the
    // cluster-wide ZCARD enforcement and fail-open posture are unchanged.
    const hadPriorOrg = this.agentOrg.has(agentId);
    const priorOrg = this.agentOrg.get(agentId);
    const rollbackOrgClaim = (): void => {
      // Undo ONLY our speculative claim — a successful registration leaves it in
      // place, and a pre-existing entry (in-place reconnect) is restored intact.
      if (hadPriorOrg) this.agentOrg.set(agentId, priorOrg as string);
      else this.agentOrg.delete(agentId);
    };
    this.agentOrg.set(agentId, organizationId);
    const connId = randomUUID();

    let admission: { admitted: boolean };
    try {
      admission = await this.sseSlots.admit(agentSseSlotsKey(organizationId), agentId, limit, connId);
    } catch (err) {
      rollbackOrgClaim();
      throw err;
    }
    if (!admission.admitted) {
      this.logger.warn(`SSE connection cap reached cluster-wide for org ${organizationId} (limit=${limit}); rejecting new connection for agent ${agentId}`);
      rollbackOrgClaim();
      try {
        res.end();
      } catch {
        // socket may already be gone
      }
      return false;
    }

    // svc-10-F10: the socket can close DURING the admit round-trip above. The
    // controller only attaches its `close` handler once this method resolves, so
    // that 'close' fires with no listener and `unregisterConnection` never runs
    // — the local maps would keep a dead entry (counting against the org's local
    // cap floor) until the same agentId reconnects. The Redis slot self-heals
    // via the staleness prune, but the local maps have no such sweep, so detect
    // the closed socket here and hand the slot back instead of registering it.
    if (res.writableEnded || res.destroyed) {
      this.logger.warn(`Agent ${agentId} SSE socket closed during registration; not registering`);
      rollbackOrgClaim();
      void this.sseSlots.release(agentSseSlotsKey(organizationId), agentId, connId);
      return false;
    }

    // H45: if a prior connection exists for this agentId (i.e. the agent
    // reconnected before the old TCP close fired) proactively end the displaced
    // response so its socket is not leaked.  The old close handler will still
    // fire but compare-and-delete in unregisterConnection will detect that the
    // map entry no longer points at it and will leave the new entry intact.
    const prior = this.connections.get(agentId);
    if (prior && prior !== res) {
      try {
        prior.end();
      } catch {
        // socket may already be gone
      }
    }
    this.connections.set(agentId, res);
    this.connIds.set(agentId, connId);
    this.agentOrg.set(agentId, organizationId);
    // Carry the in-flight set across an in-place reconnect (H45 path): a new SSE
    // socket does not stop the runs the agent is already executing, and zeroing
    // the accounting would let this pod dispatch up to 2× the agent's
    // concurrency. Entries that the agent did NOT keep are dropped by
    // reconcileInFlight within INFLIGHT_ACK_GRACE_MS. A clean disconnect still
    // clears the map (unregisterConnection), so this only affects the
    // reconnect-before-close race.
    const carried = this.slots.get(agentId)?.inFlight ?? new Map<string, number>();
    this.slots.set(agentId, { max: runsMaxConcurrent, inFlight: carried });
    void this.sseSlots.recordSeen(agentLastSeenKey(organizationId), agentId);
    this.logger.log(`Agent ${agentId} connected (maxConcurrent=${runsMaxConcurrent}, org=${organizationId})`);
    return true;
  }

  /**
   * Remove the connection for `agentId` from the dispatch map.
   *
   * When called from the SSE `close` handler, pass `expectedRes` (the
   * `Response` object that just closed).  The entry is only removed when the
   * stored reference is STILL the same object — a compare-and-delete that
   * prevents a late-firing close handler from evicting a newer connection that
   * reconnected and already replaced the stale entry (H45 / svc-01-F1).
   *
   * When called without `expectedRes` (e.g. from `revokeAgentConnection`) the
   * entry is removed unconditionally — the caller already holds the current
   * reference and the intent is a forced eviction.
   */
  unregisterConnection(agentId: string, expectedRes?: Response): void {
    // Compare-and-delete: only remove the entry if it still points at the
    // connection that is being closed.  Without this guard a late-arriving
    // TCP 'close' event from connection A would silently delete connection B
    // (the live reconnect), making the agent permanently un-dispatchable.
    if (expectedRes !== undefined) {
      const current = this.connections.get(agentId);
      if (current !== expectedRes) {
        // The entry was already replaced by a newer connection — do nothing.
        this.logger.debug(`unregisterConnection: skipped stale close for agent ${agentId} (entry already replaced)`);
        return;
      }
    }
    const organizationId = this.agentOrg.get(agentId);
    const connId = this.connIds.get(agentId);
    this.connections.delete(agentId);
    this.connIds.delete(agentId);
    this.agentOrg.delete(agentId);
    this.slots.delete(agentId);
    // ADR B3: drop the cluster-wide slot. Fired and forgotten because every
    // caller is either an express `close` handler (which must return void) or a
    // forced eviction that has already torn the socket down; `release()`
    // swallows its own errors, and a failed one ages out via the staleness
    // prune. Guarded on `organizationId` so a compare-and-delete that skipped
    // (stale close for an already-replaced entry returns before this line) can
    // never release the live reconnection's slot.
    if (organizationId) {
      void this.sseSlots.release(agentSseSlotsKey(organizationId), agentId, connId);
      // The offline timeout starts here. (svc-002-03)
      void this.sseSlots.recordSeen(agentLastSeenKey(organizationId), agentId);
    }
    this.logger.log(`Agent ${agentId} disconnected`);
  }

  /**
   * ADR B3: refresh this agent's cluster-wide slot. Called from the SSE
   * controller's existing 30 s keepalive tick — no timer of its own — so a live
   * agent stream never ages out of the ZSET while a crashed pod's entries do.
   * No-ops for an agent this pod is not holding a connection for.
   */
  touchConnection(agentId: string): void {
    const organizationId = this.agentOrg.get(agentId);
    if (!organizationId) return;
    void this.sseSlots.touch(agentSseSlotsKey(organizationId), agentId, this.connIds.get(agentId));
    void this.sseSlots.recordSeen(agentLastSeenKey(organizationId), agentId);
  }

  hasConnection(agentId: string): boolean {
    return this.connections.has(agentId);
  }

  // ---------------------------------------------------------------------------
  // Dispatch
  // ---------------------------------------------------------------------------

  /**
   * Push `run-assigned` for `flowRunId` to `agentId` over its SSE channel.
   *
   * Idempotent per run (svc-10-F4): re-dispatching a run this pod already has
   * in flight re-sends the frame (the sweep's redelivery job) but does NOT claim
   * a second slot. The slot is claimed only AFTER the SSE write succeeds — a
   * write that throws never reached the agent, so charging capacity for it would
   * leak a slot.
   *
   * The frame body comes from {@link buildRunAssignedPayload} — the SAME builder
   * `AgentRuntimeService.listAssignedRuns` uses for the reconnect-reconciliation
   * endpoint, so the two ways an agent can learn about a run cannot drift
   * (RW-RECON).
   */
  dispatchToAgent(agentId: string, flowRunId: string): boolean {
    const res = this.connections.get(agentId);
    if (!res) return false;

    const slot = this.slots.get(agentId);
    if (!slot) return false;

    const alreadyInFlight = slot.inFlight.has(flowRunId);
    if (!alreadyInFlight && slot.inFlight.size >= slot.max) {
      this.logger.debug(`Agent ${agentId} at capacity (inFlight=${slot.inFlight.size}/${slot.max}), skip dispatch for run ${flowRunId}`);
      return false;
    }

    if (!this.writeSseEvent(res, RUN_ASSIGNED_EVENT, buildRunAssignedPayload(flowRunId))) {
      this.logger.warn(`Dispatch of run ${flowRunId} to agent ${agentId} failed to write; slot not claimed`);
      return false;
    }

    if (!alreadyInFlight) slot.inFlight.set(flowRunId, Date.now());
    this.logger.log(`Dispatched run ${flowRunId} to agent ${agentId} (inFlight=${slot.inFlight.size}/${slot.max})`);
    return true;
  }

  revokeAgentConnection(agentId: string, reason: string): void {
    const res = this.connections.get(agentId);
    if (res) {
      this.writeSseEvent(res, 'revoked', { reason });
      res.end();
    }
    this.unregisterConnection(agentId);
    this.logger.log(`Agent ${agentId} connection revoked: ${reason}`);
  }

  /**
   * Release the slot `flowRunId` holds on `agentId`. Idempotent: releasing a run
   * that is not in flight (already released on this pod, or released by the
   * reconciler) is a no-op, which is the whole point of keying on the run rather
   * than decrementing a counter.
   */
  releaseSlot(agentId: string, flowRunId: string): void {
    const slot = this.slots.get(agentId);
    if (slot?.inFlight.delete(flowRunId)) {
      this.logger.debug(`Slot released for agent ${agentId} run ${flowRunId} (inFlight=${slot.inFlight.size}/${slot.max})`);
      void this.refill(agentId);
    }
  }

  // ---------------------------------------------------------------------------
  // LISTEN/NOTIFY
  // ---------------------------------------------------------------------------

  /**
   * Tear down a LISTEN client so it can never be handed back to the pool still
   * subscribed (svc-10-F6).
   *
   * A bare `release()` returns the connection to TypeORM's shared pool with
   * `LISTEN agent_run_pending` still registered and this service's handlers
   * still attached; a later checkout of that same client keeps receiving
   * NOTIFYs, and the stale handler re-dispatches every run (and pins this
   * service instance alive). `release(true)` destroys the connection instead.
   *
   * The inert error listener is deliberate: `pg`'s Client is an EventEmitter, so
   * an 'error' emitted with ZERO listeners throws out of the event loop — which
   * is exactly what a bare `removeAllListeners()` before a destroy sets up.
   */
  private disposeListenerClient(client: PoolClient): void {
    try {
      client.removeAllListeners('notification');
      client.removeAllListeners('end');
      client.removeAllListeners('error');
      client.on('error', () => undefined);
    } catch {
      // a client already torn down may not expose the emitter API — ignore
    }
    try {
      client.release(true);
    } catch {
      // already released/destroyed
    }
  }

  private async startListener(): Promise<void> {
    // svc-01-F4: destroy any stale client before re-acquiring (svc-10-F6: it is
    // still LISTENing, so it must NOT go back into the pool).
    if (this.pgClient) {
      this.disposeListenerClient(this.pgClient);
      this.pgClient = undefined;
    }

    try {
      // TypeORM's PostgresDriver holds the live pg.Pool on `.master`, but the
      // base Driver interface doesn't declare it — narrow structurally.
      const pool = (this.ds.driver as { master?: Pool }).master;
      if (!pool) {
        this.logger.warn('Driver has no pg pool; LISTEN agent_run_pending not started');
        return;
      }
      const client = await pool.connect();
      this.pgClient = client;

      // svc-01-F4: attach error + end handlers so a dropped connection is detected
      // and the LISTEN is re-established with backoff rather than silently dying.
      client.on('error', (err: Error) => {
        this.logger.error('agent_run_pending pg listener connection error — will reconnect', { err: err.message });
        this.scheduleListenerReconnect();
      });
      client.on('end', () => {
        this.logger.warn('agent_run_pending pg listener connection ended — will reconnect');
        this.scheduleListenerReconnect();
      });

      client.on('notification', (msg: Notification) => this.onPgNotification(msg));
      await client.query('LISTEN agent_run_pending');
      await client.query(`LISTEN ${AGENT_CHANGES_CHANNEL}`);
      // Nobody told it what happened before that.
      this.auth.invalidateAll();
      this.reconnectAttempt = 0; // reset on successful connect
      this.logger.log('LISTEN agent_run_pending active');
    } catch (err) {
      this.logger.error('Failed to start LISTEN agent_run_pending', err);
      this.scheduleListenerReconnect();
    }
  }

  /**
   * `agent_run_pending` NOTIFY handler — the PRIMARY dispatch path (the 30 s
   * sweep is the catch-up). Payload contract is `<agentId>:<flowRunId>`,
   * published by RunsEnqueueService.
   *
   * Extracted from the inline closure so it is directly testable (svc-10-F9).
   */
  private onPgNotification(msg: Notification): void {
    try {
      if (msg.channel === AGENT_CHANGES_CHANNEL) {
        this.onAgentChange(parseAgentChange(msg.payload));
        return;
      }
      const parts = (msg.payload ?? '').split(':');
      // Validate: exactly two non-empty colon-separated segments.
      // (Full UUID format validation is intentionally omitted — format is an
      // internal contract; bad UUIDs will simply miss the DB lookup.)
      const [agentId, flowRunId] = parts;
      if (!agentId || !flowRunId || parts.length !== 2) {
        this.logger.warn('agent_run_pending notification: unexpected payload shape', { payload: msg.payload ?? '' });
        return;
      }
      this.dispatchToAgent(agentId, flowRunId);
    } catch (err) {
      this.logger.error('agent_run_pending notification handler error', { err });
    }
  }

  /** What another server did, or this one: then it has happened already, and nothing is left to do. */
  private onAgentChange(change: AgentChange | null): void {
    switch (change?.kind) {
      case 'revoked':
      case 'deleted':
        this.auth.invalidate(change.agentId);
        if (this.hasConnection(change.agentId)) this.revokeAgentConnection(change.agentId, `agent ${change.kind}`);
        return;
      case 'token_rotated':
        this.auth.invalidate(change.agentId);
        return;
      case 'run_ended':
        this.releaseSlot(change.agentId, change.flowRunId);
        return;
      default:
        this.logger.warn('agent_changes notification: unexpected payload');
    }
  }

  /** svc-01-F4: schedule a reconnect attempt with exponential backoff. */
  private scheduleListenerReconnect(): void {
    if (this.listenerDestroyed) return;
    const delay = reconnectDelayMs(this.reconnectAttempt++);
    this.logger.warn(`LISTEN agent_run_pending: reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.listenerDestroyed) {
        void this.startListener();
      }
    }, delay);
  }

  // ---------------------------------------------------------------------------
  // Sweeper
  // ---------------------------------------------------------------------------

  // svc-01-F5: max runs processed per sweep tick to avoid long-running loops under
  // a mass-agent-outage.
  private static readonly SWEEP_BATCH_LIMIT = 200;

  async sweep(): Promise<void> {
    // svc-01-F5: skip this tick if the previous sweep is still running.
    if (this.sweepInProgress) {
      this.logger.debug('sweep: previous tick still in progress — skipping');
      return;
    }
    this.sweepInProgress = true;
    try {
      // Reconcile FIRST so capacity freed by a terminal that landed on another
      // pod is usable by this tick's pending dispatch.
      await this.reconcileInFlight();
      const connectedIds = Array.from(this.connections.keys());
      await Promise.all([this.sweepPendingRuns(connectedIds), this.sweepOfflineRuns(connectedIds), this.sweepStaleRunningRuns()]);
    } finally {
      this.sweepInProgress = false;
    }
  }

  /**
   * Re-derive this pod's per-agent in-flight sets from the authoritative
   * FlowRun rows (svc-10-F3 / svc-10-F4).
   *
   * WHY THIS EXISTS — the multi-pod slot-release hole. `slots` lives on the pod
   * holding the agent's SSE connection, but it is released by in-process
   * `KFEventEmitterV2` (EventEmitter2) events, which only fire on the pod that
   * processed the agent's terminal/retry REST call. With a load balancer and no
   * affinity between the SSE stream and those REST calls, the release routinely
   * lands on the WRONG pod and the SSE pod's accounting stays pinned until the
   * agent reconnects.
   *
   * THE CHOICE: reconcile against the DB rather than move the counter into
   * Redis. The run's status is already the authoritative record of whether an
   * agent is working on it, so the in-flight set is *derived* state and a
   * pod-local cache of it only needs periodic correction — no new shared
   * mutable state, no new failure mode, no migration, and it self-heals every
   * class of drift at once (cross-pod terminal, duplicate dispatch, lost
   * `run-assigned` frame, pod restart). The cost is convergence latency:
   * capacity comes back within INFLIGHT_ACK_GRACE_MS + one sweep tick instead of
   * instantly. The in-process event handlers below, and `run_ended` of the other
   * servers, stay as the fast path; this is the backstop that makes them optional.
   *
   * An entry survives only while the run is RUNNING for THIS agent. Anything
   * else — terminal, cancelled, re-queued for retry, re-targeted, deleted, or
   * still-QUEUED past the ack grace — releases the slot.
   */
  private async reconcileInFlight(): Promise<void> {
    const now = Date.now();

    // orgId → agentId → aged flowRunIds. Grouped by org so the read stays
    // tenant-scoped (no @cross-org marker needed): every connected agent's org
    // is already known from `agentOrg`.
    const byOrg = new Map<string, Map<string, string[]>>();
    for (const [agentId, slot] of this.slots) {
      const organizationId = this.agentOrg.get(agentId);
      if (!organizationId) continue;
      for (const [flowRunId, dispatchedAt] of slot.inFlight) {
        if (now - dispatchedAt < INFLIGHT_ACK_GRACE_MS) continue;
        let perAgent = byOrg.get(organizationId);
        if (!perAgent) {
          perAgent = new Map<string, string[]>();
          byOrg.set(organizationId, perAgent);
        }
        const forAgent = perAgent.get(agentId);
        if (forAgent) forAgent.push(flowRunId);
        else perAgent.set(agentId, [flowRunId]);
      }
    }
    if (byOrg.size === 0) return;

    for (const [organizationId, perAgent] of byOrg) {
      const flowRunIds = [...perAgent.values()].flat();
      try {
        const running = await this.flowRunsRead.find({
          where: { organizationId, flowRunId: In(flowRunIds), status: RunStatusENUM.RUNNING },
          select: { flowRunId: true, executionTargetAgentId: true },
        });
        const stillRunning = new Set(running.filter((r) => r.executionTargetAgentId).map((r) => `${r.executionTargetAgentId ?? ''}:${r.flowRunId}`));

        for (const [agentId, runIds] of perAgent) {
          for (const flowRunId of runIds) {
            if (stillRunning.has(`${agentId}:${flowRunId}`)) continue;
            this.releaseStaleInFlight(agentId, flowRunId);
          }
        }
      } catch (err) {
        this.logger.error('reconcileInFlight failed', { err, org_id: organizationId });
      }
    }
  }

  /**
   * Release an in-flight entry the reconciler could not corroborate — but only
   * if it is STILL aged. An entry released and re-claimed during the
   * reconciler's `await` (a terminal followed by a retry re-dispatch) carries a
   * fresh timestamp, and dropping that would under-count a slot the agent has
   * just been handed.
   */
  private releaseStaleInFlight(agentId: string, flowRunId: string): void {
    const slot = this.slots.get(agentId);
    const dispatchedAt = slot?.inFlight.get(flowRunId);
    if (slot === undefined || dispatchedAt === undefined) return;
    if (Date.now() - dispatchedAt < INFLIGHT_ACK_GRACE_MS) return;
    slot.inFlight.delete(flowRunId);
    this.logger.debug(`Reconciled stale in-flight slot for agent ${agentId} run ${flowRunId} (inFlight=${slot.inFlight.size}/${slot.max})`);
  }

  /**
   * The oldest runs that wait for each of `limits`' agents, at most that many of each: with one limit for all,
   * the backlog of an agent that is full would keep the others from getting any (svc-002-04).
   */
  private async waitingRuns(runs: Repository<FlowRun>, limits: ReadonlyMap<string, number>): Promise<Array<{ agentId: string; flowRunId: string }>> {
    // Dispatches for every connected agent regardless of org; without the marker the dev/CI
    // installMissingOrgFilterGuard rejects it outright. The conditions are those of claimStart.
    return runs.query(
      `/* @cross-org: agent dispatch pushes queued runs to every connected agent across orgs */
       SELECT agent."agentId", waiting."flowRunId"
         FROM unnest($1::uuid[], $2::int[]) AS agent("agentId", "limit")
        CROSS JOIN LATERAL (
          SELECT "flow_runs"."flowRunId", "flow_runs"."enqueuedAt"
            FROM "flow_runs"
            JOIN "organizations" org ON org."organizationId" = "flow_runs"."organizationId" AND org."deletedDate" IS NULL
           WHERE "flow_runs"."executionTargetAgentId" = agent."agentId"
             AND "flow_runs".status = $3
             AND ("flow_runs"."retryAvailableAt" IS NULL OR "flow_runs"."retryAvailableAt" <= now())
             AND (org."isActive" OR "flow_runs".attempt > 1)
             AND ${FLOW_NOT_DELETED}
           ORDER BY "flow_runs"."enqueuedAt"
           LIMIT agent."limit"
        ) AS waiting
        ORDER BY waiting."enqueuedAt"`,
      [[...limits.keys()], [...limits.values()], RunStatusENUM.QUEUED],
    );
  }

  private async sweepPendingRuns(connectedIds: string[]): Promise<void> {
    const limits = new Map<string, number>();
    for (const agentId of connectedIds) {
      const slot = this.slots.get(agentId);
      // Those that were sent and not begun are waiting too, and are sent again. They take no other slot.
      if (slot) limits.set(agentId, Math.max(slot.max, slot.inFlight.size));
    }
    if (limits.size === 0) return;

    try {
      for (const { agentId, flowRunId } of await this.waitingRuns(this.flowRunsRead, limits)) this.dispatchToAgent(agentId, flowRunId);
    } catch (err) {
      this.logger.error('sweepPendingRuns failed', { err });
    }
  }

  /** A slot is free: takes the next run at once, not with the next sweep (svc-002-05). */
  private async refill(agentId: string): Promise<void> {
    const slot = this.slots.get(agentId);
    if (!slot || slot.inFlight.size >= slot.max) return;
    try {
      // The primary: on the replica the run that has just ended may still wait.
      for (const { flowRunId } of await this.waitingRuns(this.flowRuns, new Map([[agentId, slot.max]]))) {
        if (!this.slots.get(agentId)?.inFlight.has(flowRunId)) this.dispatchToAgent(agentId, flowRunId);
      }
    } catch (err) {
      this.logger.warn(`no next run was looked up for agent ${agentId}; the sweep does it`, { err });
    }
  }

  /**
   * RUNNING→FAILED sweep (PATTERN-RECONCILER).
   *
   * An agent may die (OOM, SIGKILL, network partition) after transitioning a run
   * to RUNNING but before emitting a terminal event. Without this reconciler such
   * runs remain RUNNING forever, blocking all capacity reads.
   *
   * A run is considered stale when its `heartbeatAt` has not been updated in the
   * last WORKER_AGENT_OFFLINE_TIMEOUT_S seconds (reuses the same env knob as the
   * offline-QUEUED sweep). Runs that were never heartbeated (heartbeatAt IS NULL)
   * are swept when their `startedAt` is stale — guarding against agents that die
   * immediately after claiming without ever writing a heartbeat.
   */
  private async sweepStaleRunningRuns(): Promise<void> {
    try {
      const staleThreshold = new Date(Date.now() - getOfflineTimeoutS() * 1000);

      // svc-01-F5: bound the result set so a mass-outage can't make a single sweep
      // run for an unbounded amount of time.
      const runs = await this.flowRunsRead
        .createQueryBuilder('run')
        .comment('@cross-org: stale RUNNING→FAILED reconciler sweeps across all orgs')
        .leftJoin('run.flow', 'flow')
        .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId', 'run.executionTargetAgentId', 'flow.flowId', 'flow.name'])
        .where('run.status = :status', { status: RunStatusENUM.RUNNING })
        .andWhere('run."executionTargetAgentId" IS NOT NULL')
        .andWhere('((run."heartbeatAt" IS NOT NULL AND run."heartbeatAt" < :threshold) OR (run."heartbeatAt" IS NULL AND run."startedAt" < :threshold))', { threshold: staleThreshold })
        .limit(AgentDispatcherService.SWEEP_BATCH_LIMIT)
        .getMany();

      if (runs.length === 0) return;

      const error = { type: PLATFORM_INCIDENT_RUN_ERROR.AGENT_STALE_HEARTBEAT, message: `Agent heartbeat stale beyond ${getOfflineTimeoutS()}s` };
      const transitioned = await this.failRunsWithCas(runs, RunStatusENUM.RUNNING, '(("heartbeatAt" IS NOT NULL AND "heartbeatAt" < :threshold) OR ("heartbeatAt" IS NULL AND "startedAt" < :threshold))', { threshold: staleThreshold }, error);

      for (const run of runs) {
        if (!transitioned.has(run.flowRunId)) continue;
        this.events.emit(mapStatusToEventName(RunStatusENUM.FAILED), {
          ...runEnded(run, error),
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });
        // This server need not be the one with the connection of the agent.
        if (run.executionTargetAgentId) await announceAgentChange(this.ds, { kind: 'run_ended', agentId: run.executionTargetAgentId, flowRunId: run.flowRunId });
        this.logger.warn(`Run ${run.flowRunId} failed — agent heartbeat stale beyond ${getOfflineTimeoutS()}s`, { flowRunId: run.flowRunId, org_id: run.organizationId });
      }

      if (runs.length >= AgentDispatcherService.SWEEP_BATCH_LIMIT) {
        this.logger.warn(`sweepStaleRunningRuns: hit SWEEP_BATCH_LIMIT (${AgentDispatcherService.SWEEP_BATCH_LIMIT}); more stale runs may remain — will catch up next tick`);
      }
    } catch (err) {
      this.logger.error('sweepStaleRunningRuns failed', { err });
    }
  }

  private async sweepOfflineRuns(connectedIds: string[]): Promise<void> {
    try {
      if (Date.now() < this.clusterLivenessDegradedUntilMs) {
        this.logger.debug('sweepOfflineRuns: cluster liveness recently unreadable — deferring offline failures');
        return;
      }

      const offlineThreshold = new Date(Date.now() - getOfflineTimeoutS() * 1000);
      // svc-10-F5: gate on the LATER of enqueuedAt and retryAvailableAt. The
      // retry requeue (agentRuntime.applyTerminal) resets workerId/startedAt/
      // heartbeatAt but deliberately NOT enqueuedAt, and sets retryAvailableAt up
      // to WORKER_AGENT_RETRY_CEILING_S (1800s default) into the future — far
      // past this 300s offline timeout. Keying on enqueuedAt alone therefore gave
      // a retrying run ZERO offline grace: any brief disconnect during its
      // backoff failed it as agent_offline before the retry was even due.
      // Postgres GREATEST ignores NULLs, so a never-retried run still compares on
      // enqueuedAt.
      const ageClause = 'GREATEST(run."enqueuedAt", run."retryAvailableAt") < :threshold';

      // Find runs queued for offline agents (agents NOT in the connected set)
      // We must exclude null executionTargetAgentId (those are for the regular runner)
      let qb = this.flowRunsRead
        .createQueryBuilder('run')
        .comment('@cross-org: system sweep marks stale agent-targeted runs as FAILED across all orgs')
        .leftJoin('run.flow', 'flow')
        .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId', 'run.executionTargetAgentId', 'flow.flowId', 'flow.name'])
        .where('run.status = :status', { status: RunStatusENUM.QUEUED })
        .andWhere('run."executionTargetAgentId" IS NOT NULL')
        .andWhere(ageClause, { threshold: offlineThreshold });

      if (connectedIds.length > 0) {
        // Cheap pre-filter only: an agent connected to THIS pod is definitely
        // live. Agents connected to OTHER pods are excluded below, from Redis.
        qb = qb.andWhere('run."executionTargetAgentId" NOT IN (:...connectedIds)', { connectedIds });
      }

      // svc-01-F5: bound per tick.
      const candidates = await qb.limit(AgentDispatcherService.SWEEP_BATCH_LIMIT).getMany();

      if (candidates.length === 0) return;

      // svc-10-F2: "not connected to THIS pod" is NOT "offline". `connections` is
      // a process-local map, and multi-pod is the intended topology (that is why
      // dispatch runs over pg LISTEN/NOTIFY and why ADR B3 made the SSE cap
      // cluster-wide). Without this check, pod A fails the backlog of a perfectly
      // healthy agent that happens to hold its stream on pod B.
      //
      // AUTHORITY: the ADR B3 Redis ZSET, not the agents table. The table's
      // lastConnectedAt/lastDisconnectedAt are written once per connect/disconnect
      // and are NOT heartbeated, so a SIGKILLed pod (every rolling deploy) leaves
      // an agent looking permanently connected — which would disable this sweep
      // entirely, the opposite failure. The ZSET is refreshed by each stream's
      // existing 30 s keepalive and self-prunes, so absence from it means "no pod
      // has heard from this agent in SSE_SLOT_STALE_AFTER_MS".
      const runs = await this.filterClusterOfflineRuns(candidates);
      if (runs === null || runs.length === 0) return;

      const error = { type: PLATFORM_INCIDENT_RUN_ERROR.AGENT_OFFLINE, message: 'Agent was offline for too long' };
      const transitioned = await this.failRunsWithCas(runs, RunStatusENUM.QUEUED, 'GREATEST("enqueuedAt", "retryAvailableAt") < :threshold', { threshold: offlineThreshold }, error);

      for (const run of runs) {
        if (!transitioned.has(run.flowRunId)) continue;
        // The sweep marks these runs FAILED, so emit run.failed (not the
        // hardcoded run.completed it used before) — otherwise consumers that
        // branch on success vs failure treated an offline-agent failure as a
        // successful run.
        this.events.emit(mapStatusToEventName(RunStatusENUM.FAILED), {
          ...runEnded(run, error),
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });
        this.logger.warn(`Run ${run.flowRunId} failed — agent offline beyond ${getOfflineTimeoutS()}s threshold`, { flowRunId: run.flowRunId, org_id: run.organizationId });
      }

      if (candidates.length >= AgentDispatcherService.SWEEP_BATCH_LIMIT) {
        this.logger.warn(`sweepOfflineRuns: hit SWEEP_BATCH_LIMIT (${AgentDispatcherService.SWEEP_BATCH_LIMIT}); more offline runs may remain — will catch up next tick`);
      }
    } catch (err) {
      this.logger.error('sweepOfflineRuns failed', { err });
    }
  }

  /**
   * Keep only candidates whose target agent is gone: no live SSE stream on ANY
   * pod, and not heard from for the whole offline timeout. The candidates query
   * checks only the RUN's age, and a run can be old because its agent is busy: a
   * few seconds of disconnect must not fail that backlog. (svc-002-03)
   *
   * Returns `null` when cluster-wide state could not be read — the sweep then
   * fails NOTHING this tick and arms {@link clusterLivenessDegradedUntilMs}.
   * That direction is deliberate and is NOT the fail-OPEN posture the SSE cap
   * takes: an unreadable cap degrades to a per-pod bound (a resource control),
   * whereas guessing here would terminate a customer's runs on evidence we do
   * not have. Runs simply wait for the next tick.
   */
  private async filterClusterOfflineRuns(candidates: FlowRun[]): Promise<FlowRun[] | null> {
    const goneSince = Date.now() - getOfflineTimeoutS() * 1000;
    const offlineByOrg = new Map<string, Set<string>>();
    for (const organizationId of new Set(candidates.map((r) => r.organizationId))) {
      const members = await this.sseSlots.liveMembers(agentSseSlotsKey(organizationId));
      const targets = new Set(candidates.filter((r) => r.organizationId === organizationId).map((r) => r.executionTargetAgentId));
      const absent = [...targets].filter((id): id is string => !!id && !members?.has(id));
      const seen = members && (await this.sseSlots.lastSeen(agentLastSeenKey(organizationId), absent));
      if (!seen) {
        this.clusterLivenessDegradedUntilMs = Date.now() + CLUSTER_LIVENESS_RECOVERY_MS;
        this.logger.warn(`sweepOfflineRuns: cluster connection state unreadable for org ${organizationId}; failing no runs for ${CLUSTER_LIVENESS_RECOVERY_MS}ms`);
        return null;
      }
      offlineByOrg.set(organizationId, new Set(absent.filter((id) => (seen.get(id) ?? Infinity) < goneSince)));
    }
    return candidates.filter((run) => run.executionTargetAgentId && offlineByOrg.get(run.organizationId)?.has(run.executionTargetAgentId));
  }

  /**
   * Batch-fail `runs`, guarded by a compare-and-swap, and return the ids that
   * ACTUALLY transitioned (svc-10-F1).
   *
   * The candidates come from the READ REPLICA, whose lag is precisely the window
   * in which an agent claims a QUEUED run (claimStart's `status = QUEUED` CAS) or
   * posts a terminal SUCCEEDED (applyTerminal's `status NOT IN (terminal)` CAS).
   * An unguarded `UPDATE ... WHERE flowRunId IN (...)` stomps that state to FAILED
   * and fires a second, contradictory `run.failed`. Pinning the expected prior
   * status AND the time predicate that motivated the failure makes the write
   * atomic against the PRIMARY, and `RETURNING` makes the event emission follow
   * the rows that really moved instead of the rows we merely selected — the same
   * discipline claimStart/heartbeat/applyTerminal already follow.
   */
  private async failRunsWithCas(runs: FlowRun[], expectedStatus: RunStatusENUM, extraPredicate: string, params: Record<string, unknown>, error: { type: string; message: string }): Promise<Set<string>> {
    const result = await this.flowRuns
      .createQueryBuilder()
      .update(FlowRun)
      .comment('@cross-org: system sweep fails agent-targeted runs across all orgs')
      .set({ status: RunStatusENUM.FAILED, finishedAt: new Date(), error })
      .where(`"flowRunId" IN (:...flowRunIds) AND "organizationId" IN (:...organizationIds) AND status = :expectedStatus AND ${extraPredicate}`, {
        flowRunIds: runs.map((r) => r.flowRunId),
        // Redundant with the primary-key IN-list, but it keeps the write
        // tenant-scoped in form as well as in fact (and satisfies the dev-only
        // missing-org-filter guard on this cross-org sweep).
        organizationIds: [...new Set(runs.map((r) => r.organizationId))],
        expectedStatus,
        ...params,
      })
      .returning(['flowRunId'])
      .execute();

    const rows = (result.raw ?? []) as Array<{ flowRunId?: string }>;
    const transitioned = new Set(rows.map((r) => r.flowRunId).filter((id): id is string => typeof id === 'string'));
    if (transitioned.size !== runs.length) {
      this.logger.warn(`sweep CAS skipped ${runs.length - transitioned.size}/${runs.length} run(s) that changed status between the replica read and the write`);
    }
    return transitioned;
  }

  // ---------------------------------------------------------------------------
  // Event handler
  // ---------------------------------------------------------------------------

  @OnEvent('agent.revoked')
  onAgentRevoked(payload: { agentId: string }): void {
    this.revokeAgentConnection(payload.agentId, 'agent revoked');
  }

  @OnEvent('agent.deleted')
  onAgentDeleted(payload: { agentId: string }): void {
    if (this.hasConnection(payload.agentId)) this.revokeAgentConnection(payload.agentId, 'agent deleted');
  }

  /**
   * Release the agent concurrency slot when a dispatched run reaches a terminal
   * state. dispatchToAgent() claims a slot keyed by flowRunId; without this
   * handler the slot was never returned, so an agent permanently lost capacity
   * after each run and eventually stopped accepting dispatches. Terminal events
   * carry only flowRunId/organizationId, so we resolve the owning agent from the
   * FlowRun row.
   *
   * Bound to every terminal event the platform emits — completed (incl. the
   * offline-sweep FAILED above), failed, cancelled, and timed_out. Idempotent:
   * releaseSlot() no-ops when the run is not in flight on this pod.
   *
   * FAST PATH ONLY. EventEmitter2 is in-process, so this fires on whichever pod
   * handled the agent's terminal REST call — which need not be the pod holding
   * its SSE stream. That one hears it as `run_ended` on the channel of
   * {@link AGENT_CHANGES_CHANNEL}. reconcileInFlight() is the backstop; see its
   * doc-comment for why the correction is DB-derived rather than a shared
   * counter.
   */
  @OnEvent('run.completed')
  @OnEvent('run.failed')
  @OnEvent('run.cancelled')
  @OnEvent('run.timed_out')
  async onRunTerminal(payload: { flowRunId?: string; organizationId?: string }): Promise<void> {
    // agdisp-2: a run this pod never dispatched to holds no local slot, so the
    // resolveAgentForRun read-replica findOne and the subsequent releaseSlot
    // would both no-op. The offline sweep emits run.failed for up to
    // SWEEP_BATCH_LIMIT (200) such never-dispatched QUEUED runs per tick in a
    // mass outage — that many pointless reads. Slot accounting is keyed on
    // flowRunId, so a direct local-slot check short-circuits before the read.
    // reconcileInFlight stays the backstop for any slot that does exist.
    if (!payload.flowRunId || !this.hasLocalSlotForRun(payload.flowRunId)) return;
    const agentId = await this.resolveAgentForRun(payload.flowRunId, payload.organizationId);
    if (agentId) this.releaseSlot(agentId, payload.flowRunId);
  }

  /**
   * Does THIS pod hold an in-flight slot for `flowRunId` on any agent? The slot
   * maps are keyed agentId → inFlight(flowRunId), so a run this pod dispatched is
   * findable without touching the DB. Used to skip the resolve+release read for
   * terminals of runs this pod never handled (agdisp-2).
   */
  private hasLocalSlotForRun(flowRunId: string): boolean {
    for (const slot of this.slots.values()) {
      if (slot.inFlight.has(flowRunId)) return true;
    }
    return false;
  }

  /**
   * A run that an agent reported as transiently failed is requeued for retry
   * (RUNNING→QUEUED) rather than reaching terminal, so no run.* terminal event
   * fires. Release the slot here so the agent doesn't leak capacity across
   * retries; the sweep re-dispatches the QUEUED run and re-claims a slot.
   */
  @OnEvent('run.retrying')
  async onRunRetrying(payload: { flowRunId?: string; organizationId?: string }): Promise<void> {
    const agentId = await this.resolveAgentForRun(payload.flowRunId, payload.organizationId);
    if (agentId && payload.flowRunId) this.releaseSlot(agentId, payload.flowRunId);
  }

  /**
   * Resolve the agent a run was dispatched to, scoped by organizationId so a
   * terminal event can never release a slot for another org's run. Returns null
   * for non-agent runs (regular runner, executionTargetAgentId IS NULL), missing
   * payload fields, or any read error — release is best-effort and must never
   * throw out of an event handler.
   */
  private async resolveAgentForRun(flowRunId?: string, organizationId?: string): Promise<string | null> {
    if (!flowRunId || !organizationId) return null;
    try {
      const run = await this.flowRunsRead.findOne({
        where: { flowRunId, organizationId },
        select: {
          executionTargetAgentId: true,
        },
      });
      return run?.executionTargetAgentId ?? null;
    } catch (err) {
      this.logger.warn('resolveAgentForRun failed', { err, flowRunId });
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Returns false when the frame could not be handed to the socket at all. */
  private writeSseEvent(res: Response, event: string, data: unknown): boolean {
    try {
      if (res.writableEnded || res.destroyed) return false;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      // NB: res.write()'s own boolean is BACKPRESSURE (kernel buffer full), not
      // delivery failure — the frame is still queued. Only a throw means the
      // write never happened.
      return true;
    } catch (err) {
      // Socket may have closed between the connected-check and the write; log
      // and swallow — the 'close' handler will clean up the connection entry.
      this.logger.warn('writeSseEvent failed (socket likely closed)', { event, err });
      return false;
    }
  }
}
