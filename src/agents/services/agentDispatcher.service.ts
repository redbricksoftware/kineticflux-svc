// svc/src/agents/services/agentDispatcher.service.ts
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';
import type { Response } from 'express';
import type { Pool, PoolClient, Notification } from 'pg';

const SWEEP_INTERVAL_S = parseInt(process.env.WORKER_AGENT_SWEEP_INTERVAL_S ?? '30', 10);
// Read as a getter so test environments can override WORKER_AGENT_OFFLINE_TIMEOUT_S
// before the suite boots (the module-level const would be frozen at import time under ESM).
function getOfflineTimeoutS(): number {
  return parseInt(process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S ?? '300', 10);
}

@Injectable()
export class AgentDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentDispatcherService.name);

  /** One SSE Response per connected agent */
  private readonly connections = new Map<string, Response>();

  /** Concurrency tracking per agent */
  private readonly slots = new Map<string, { max: number; inFlight: number }>();

  private sweepTimer?: ReturnType<typeof setInterval>;
  private pgClient?: PoolClient; // raw pg client from the DataSource driver pool

  constructor(
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
  ) {}

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async onModuleInit(): Promise<void> {
    await this.startListener();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_S * 1000);
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.pgClient?.release?.();
  }

  // ---------------------------------------------------------------------------
  // Connection management
  // ---------------------------------------------------------------------------

  registerConnection(agentId: string, runsMaxConcurrent: number, res: Response): void {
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
    this.slots.set(agentId, { max: runsMaxConcurrent, inFlight: 0 });
    this.logger.log(`Agent ${agentId} connected (maxConcurrent=${runsMaxConcurrent})`);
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
    this.connections.delete(agentId);
    this.slots.delete(agentId);
    this.logger.log(`Agent ${agentId} disconnected`);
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
    try {
      // TypeORM's PostgresDriver holds the live pg.Pool on `.master`, but the
      // base Driver interface doesn't declare it — narrow structurally.
      const pool = (this.ds.driver as { master?: Pool }).master;
      if (!pool) {
        this.logger.warn('Driver has no pg pool; LISTEN agent_run_pending not started');
        return;
      }
      this.pgClient = await pool.connect();
      await this.pgClient.query('LISTEN agent_run_pending');
      this.pgClient.on('notification', (msg: Notification) => {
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
    }
  }

  // ---------------------------------------------------------------------------
  // Sweeper
  // ---------------------------------------------------------------------------

  async sweep(): Promise<void> {
    const connectedIds = Array.from(this.connections.keys());

    await Promise.all([this.sweepPendingRuns(connectedIds), this.sweepOfflineRuns(connectedIds), this.sweepStaleRunningRuns()]);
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

      const runs = await this.flowRunsRead
        .createQueryBuilder('run')
        .comment('@cross-org: stale RUNNING→FAILED reconciler sweeps across all orgs')
        .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId', 'run.executionTargetAgentId'])
        .where('run.status = :status', { status: RunStatusENUM.RUNNING })
        .andWhere('run."executionTargetAgentId" IS NOT NULL')
        .andWhere('(run."heartbeatAt" IS NOT NULL AND run."heartbeatAt" < :threshold) OR (run."heartbeatAt" IS NULL AND run."startedAt" < :threshold)', { threshold: staleThreshold })
        .getMany();

      for (const run of runs) {
        await this.flowRuns.update(
          { flowRunId: run.flowRunId, organizationId: run.organizationId },
          {
            status: RunStatusENUM.FAILED,
            finishedAt: new Date(),
            error: { type: 'agent_stale_heartbeat', message: `Agent heartbeat stale beyond ${getOfflineTimeoutS()}s` },
          },
        );

        this.events.emit(mapStatusToEventName(RunStatusENUM.FAILED), {
          flowRunId: run.flowRunId,
          flowId: run.flowId,
          organizationId: run.organizationId,
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });

        this.logger.warn(`Run ${run.flowRunId} failed — agent heartbeat stale beyond ${getOfflineTimeoutS()}s`, { flowRunId: run.flowRunId, org_id: run.organizationId });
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

      const runs = await qb.getMany();

      for (const run of runs) {
        await this.flowRuns.update(
          { flowRunId: run.flowRunId, organizationId: run.organizationId },
          {
            status: RunStatusENUM.FAILED,
            finishedAt: new Date(),
            error: { type: 'agent_offline', message: 'Agent was offline for too long' },
          },
        );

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
