// svc/src/agents/services/agentDispatcher.service.ts
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service';
import type { Response } from 'express';

const SWEEP_INTERVAL_S = parseInt(process.env.WORKER_AGENT_SWEEP_INTERVAL_S ?? '30', 10);
const OFFLINE_TIMEOUT_S = parseInt(process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S ?? '300', 10);

@Injectable()
export class AgentDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentDispatcherService.name);

  /** One SSE Response per connected agent */
  private readonly connections = new Map<string, Response>();

  /** Concurrency tracking per agent */
  private readonly slots = new Map<string, { max: number; inFlight: number }>();

  private sweepTimer?: ReturnType<typeof setInterval>;
  private pgClient?: any; // raw pg client from the DataSource driver pool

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
    this.connections.set(agentId, res);
    this.slots.set(agentId, { max: runsMaxConcurrent, inFlight: 0 });
    this.logger.log(`Agent ${agentId} connected (maxConcurrent=${runsMaxConcurrent})`);
  }

  unregisterConnection(agentId: string): void {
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
      this.logger.debug(
        `Agent ${agentId} at capacity (inFlight=${slot.inFlight}/${slot.max}), skip dispatch for run ${flowRunId}`,
      );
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
      const driver = this.ds.driver as any;
      const pool = driver.master;
      this.pgClient = await pool.connect();
      await this.pgClient.query('LISTEN agent_run_pending');
      this.pgClient.on('notification', (msg: any) => {
        const [agentId, flowRunId] = (msg.payload ?? '').split(':');
        if (agentId && flowRunId) {
          this.dispatchToAgent(agentId, flowRunId);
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

    await Promise.all([
      this.sweepPendingRuns(connectedIds),
      this.sweepOfflineRuns(connectedIds),
    ]);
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
        select: ['flowRunId', 'executionTargetAgentId'],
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

  private async sweepOfflineRuns(connectedIds: string[]): Promise<void> {
    try {
      const offlineThreshold = new Date(Date.now() - OFFLINE_TIMEOUT_S * 1000);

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
            error: { type: 'agent_offline', message: 'Agent was offline for too long' } as object,
          },
        );

        this.events.emit('run.completed', {
          flowRunId: run.flowRunId,
          flowId: run.flowId,
          organizationId: run.organizationId,
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });

        this.logger.warn(
          `Run ${run.flowRunId} failed — agent offline beyond ${OFFLINE_TIMEOUT_S}s threshold`,
          { flowRunId: run.flowRunId, org_id: run.organizationId },
        );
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

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private writeSseEvent(res: Response, event: string, data: unknown): void {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
