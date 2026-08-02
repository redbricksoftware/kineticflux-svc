// svc/src/agents/services/agentDispatcher.service.ts
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';
import { PLATFORM_INCIDENT_RUN_ERROR } from '../../runs/platformIncidentError.util.js';
import type { Response } from 'express';
import type { Pool, PoolClient, Notification } from 'pg';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { agentSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';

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
function getSsePerOrgLimit(): number {
  const n = parseInt(process.env.SSE_PER_ORG_LIMIT ?? '50', 10);
  return Number.isFinite(n) && n > 0 ? n : 50;
}

// svc-01-F4: backoff delays (ms) for LISTEN reconnect attempts.
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** Clamp reconnect attempt index to the last delay in the backoff array. */
function reconnectDelayMs(attempt: number): number {
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

@Injectable()
export class AgentDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentDispatcherService.name);

  /** One SSE Response per connected agent */
  private readonly connections = new Map<string, Response>();

  /** orgId for each connected agentId (for per-org cap accounting) */
  private readonly agentOrg = new Map<string, string>();

  /** Concurrency tracking per agent */
  private readonly slots = new Map<string, { max: number; inFlight: number }>();

  private sweepTimer?: ReturnType<typeof setInterval>;
  private pgClient?: PoolClient; // raw pg client from the DataSource driver pool

  // svc-01-F4: track reconnect state so we can back off and stop retrying after module destroy.
  private listenerDestroyed = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  // svc-01-F5: re-entrancy guard — a slow sweep must not overlap the next tick.
  private sweepInProgress = false;

  constructor(
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
    // NOT `slots` — that name is already taken by the per-agent dispatch
    // concurrency map above, which is an unrelated bound (runs in flight per
    // agent, not SSE connections per org).
    private readonly sseSlots: SseSlotAccountingService,
  ) {}

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async onModuleInit(): Promise<void> {
    await this.startListener();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_S * 1000);
  }

  onModuleDestroy(): void {
    // svc-01-F4: stop any pending reconnect timer before releasing the client.
    this.listenerDestroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.pgClient?.release?.();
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

    const admission = await this.sseSlots.admit(agentSseSlotsKey(organizationId), agentId, limit);
    if (!admission.admitted) {
      this.logger.warn(`SSE connection cap reached cluster-wide for org ${organizationId} (limit=${limit}); rejecting new connection for agent ${agentId}`);
      try {
        res.end();
      } catch {
        // socket may already be gone
      }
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
    this.agentOrg.set(agentId, organizationId);
    this.slots.set(agentId, { max: runsMaxConcurrent, inFlight: 0 });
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
    this.connections.delete(agentId);
    this.agentOrg.delete(agentId);
    this.slots.delete(agentId);
    // ADR B3: drop the cluster-wide slot. Fired and forgotten because every
    // caller is either an express `close` handler (which must return void) or a
    // forced eviction that has already torn the socket down; `release()`
    // swallows its own errors, and a failed one ages out via the staleness
    // prune. Guarded on `organizationId` so a compare-and-delete that skipped
    // (stale close for an already-replaced entry returns before this line) can
    // never release the live reconnection's slot.
    if (organizationId) void this.sseSlots.release(agentSseSlotsKey(organizationId), agentId);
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
    void this.sseSlots.touch(agentSseSlotsKey(organizationId), agentId);
  }

  hasConnection(agentId: string): boolean {
    return this.connections.has(agentId);
  }

  // ---------------------------------------------------------------------------
  // Dispatch
  // ---------------------------------------------------------------------------

  dispatchToAgent(agentId: string, flowRunId: string): boolean {
    const res = this.connections.get(agentId);
    if (!res) return false;

    const slot = this.slots.get(agentId);
    if (!slot) return false;

    if (slot.inFlight >= slot.max) {
      this.logger.debug(`Agent ${agentId} at capacity (inFlight=${slot.inFlight}/${slot.max}), skip dispatch for run ${flowRunId}`);
      return false;
    }

    slot.inFlight += 1;
    this.writeSseEvent(res, 'run-assigned', { flowRunId });
    this.logger.log(`Dispatched run ${flowRunId} to agent ${agentId} (inFlight=${slot.inFlight}/${slot.max})`);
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

  releaseSlot(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (slot && slot.inFlight > 0) {
      slot.inFlight -= 1;
      this.logger.debug(`Slot released for agent ${agentId} (inFlight=${slot.inFlight}/${slot.max})`);
    }
  }

  // ---------------------------------------------------------------------------
  // LISTEN/NOTIFY
  // ---------------------------------------------------------------------------

  private async startListener(): Promise<void> {
    // svc-01-F4: release any stale client before re-acquiring.
    if (this.pgClient) {
      try {
        this.pgClient.release();
      } catch {
        // ignore
      }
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

      await client.query('LISTEN agent_run_pending');
      this.reconnectAttempt = 0; // reset on successful connect
      client.on('notification', (msg: Notification) => {
        try {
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
      });
      this.logger.log('LISTEN agent_run_pending active');
    } catch (err) {
      this.logger.error('Failed to start LISTEN agent_run_pending', err);
      this.scheduleListenerReconnect();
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
      const connectedIds = Array.from(this.connections.keys());
      await Promise.all([this.sweepPendingRuns(connectedIds), this.sweepOfflineRuns(connectedIds), this.sweepStaleRunningRuns()]);
    } finally {
      this.sweepInProgress = false;
    }
  }

  private async sweepPendingRuns(connectedIds: string[]): Promise<void> {
    if (connectedIds.length === 0) return;

    try {
      const now = new Date();
      const runs = await this.flowRunsRead.find({
        where: [
          {
            status: RunStatusENUM.QUEUED,
            executionTargetAgentId: In(connectedIds),
            retryAvailableAt: IsNull(),
          },
          {
            status: RunStatusENUM.QUEUED,
            executionTargetAgentId: In(connectedIds),
            retryAvailableAt: LessThanOrEqual(now),
          },
        ],
        select: {
          flowRunId: true,
          executionTargetAgentId: true,
        },
      });

      for (const run of runs) {
        if (run.executionTargetAgentId) {
          this.dispatchToAgent(run.executionTargetAgentId, run.flowRunId);
        }
      }
    } catch (err) {
      this.logger.error('sweepPendingRuns failed', { err });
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
        .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId', 'run.executionTargetAgentId'])
        .where('run.status = :status', { status: RunStatusENUM.RUNNING })
        .andWhere('run."executionTargetAgentId" IS NOT NULL')
        .andWhere('(run."heartbeatAt" IS NOT NULL AND run."heartbeatAt" < :threshold) OR (run."heartbeatAt" IS NULL AND run."startedAt" < :threshold)', { threshold: staleThreshold })
        .limit(AgentDispatcherService.SWEEP_BATCH_LIMIT)
        .getMany();

      if (runs.length === 0) return;

      // svc-01-F5: batch the status writes — one UPDATE IN (...) instead of
      // N sequential round-trips.
      const runIds = runs.map((r) => r.flowRunId);
      await this.flowRuns.update(
        { flowRunId: In(runIds) },
        {
          status: RunStatusENUM.FAILED,
          finishedAt: new Date(),
          // Named constant, not a literal: auto-diagnosis eligibility gates on this
          // exact type so an agent outage doesn't buy a PAID LLM diagnosis (SVC-DIAG-4).
          error: { type: PLATFORM_INCIDENT_RUN_ERROR.AGENT_STALE_HEARTBEAT, message: `Agent heartbeat stale beyond ${getOfflineTimeoutS()}s` },
        },
      );

      for (const run of runs) {
        this.events.emit(mapStatusToEventName(RunStatusENUM.FAILED), {
          flowRunId: run.flowRunId,
          flowId: run.flowId,
          organizationId: run.organizationId,
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });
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
      const offlineThreshold = new Date(Date.now() - getOfflineTimeoutS() * 1000);

      // Find runs queued for offline agents (agents NOT in the connected set)
      // We must exclude null executionTargetAgentId (those are for the regular runner)
      let qb = this.flowRunsRead
        .createQueryBuilder('run')
        .comment('@cross-org: system sweep marks stale agent-targeted runs as FAILED across all orgs')
        .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId'])
        .where('run.status = :status', { status: RunStatusENUM.QUEUED })
        .andWhere('run."executionTargetAgentId" IS NOT NULL')
        .andWhere('run."enqueuedAt" < :threshold', { threshold: offlineThreshold });

      if (connectedIds.length > 0) {
        qb = qb.andWhere('run."executionTargetAgentId" NOT IN (:...connectedIds)', { connectedIds });
      }

      // svc-01-F5: bound per tick.
      const runs = await qb.limit(AgentDispatcherService.SWEEP_BATCH_LIMIT).getMany();

      if (runs.length === 0) return;

      // svc-01-F5: batch the status writes.
      const runIds = runs.map((r) => r.flowRunId);
      await this.flowRuns.update(
        { flowRunId: In(runIds) },
        {
          status: RunStatusENUM.FAILED,
          finishedAt: new Date(),
          error: { type: PLATFORM_INCIDENT_RUN_ERROR.AGENT_OFFLINE, message: 'Agent was offline for too long' },
        },
      );

      for (const run of runs) {
        // The sweep marks these runs FAILED, so emit run.failed (not the
        // hardcoded run.completed it used before) — otherwise consumers that
        // branch on success vs failure treated an offline-agent failure as a
        // successful run.
        this.events.emit(mapStatusToEventName(RunStatusENUM.FAILED), {
          flowRunId: run.flowRunId,
          flowId: run.flowId,
          organizationId: run.organizationId,
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });
        this.logger.warn(`Run ${run.flowRunId} failed — agent offline beyond ${getOfflineTimeoutS()}s threshold`, { flowRunId: run.flowRunId, org_id: run.organizationId });
      }

      if (runs.length >= AgentDispatcherService.SWEEP_BATCH_LIMIT) {
        this.logger.warn(`sweepOfflineRuns: hit SWEEP_BATCH_LIMIT (${AgentDispatcherService.SWEEP_BATCH_LIMIT}); more offline runs may remain — will catch up next tick`);
      }
    } catch (err) {
      this.logger.error('sweepOfflineRuns failed', { err });
    }
  }

  // ---------------------------------------------------------------------------
  // Event handler
  // ---------------------------------------------------------------------------

  @OnEvent('agent.revoked')
  onAgentRevoked(payload: { agentId: string }): void {
    this.revokeAgentConnection(payload.agentId, 'agent revoked');
  }

  /**
   * Release the agent concurrency slot when a dispatched run reaches a terminal
   * state. dispatchToAgent() increments slot.inFlight; without this handler the
   * slot was never returned, so an agent permanently lost capacity after each
   * run and eventually stopped accepting dispatches (its inFlight stayed pinned
   * at max). Terminal events carry only flowRunId/organizationId, so we resolve
   * the owning agent from the FlowRun row.
   *
   * Bound to every terminal event the platform emits — completed (incl. the
   * offline-sweep FAILED above), failed, cancelled, and timed_out. Idempotent:
   * releaseSlot() no-ops when inFlight is already 0 or the agent disconnected.
   */
  @OnEvent('run.completed')
  @OnEvent('run.failed')
  @OnEvent('run.cancelled')
  @OnEvent('run.timed_out')
  async onRunTerminal(payload: { flowRunId?: string; organizationId?: string }): Promise<void> {
    const agentId = await this.resolveAgentForRun(payload.flowRunId, payload.organizationId);
    if (agentId) this.releaseSlot(agentId);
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
    if (agentId) this.releaseSlot(agentId);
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

  private writeSseEvent(res: Response, event: string, data: unknown): void {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (err) {
      // Socket may have closed between the connected-check and the write; log
      // and swallow — the 'close' handler will clean up the connection entry.
      this.logger.warn('writeSseEvent failed (socket likely closed)', { event, err });
    }
  }
}
