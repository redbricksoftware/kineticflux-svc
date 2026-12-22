import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash } from 'node:crypto';
import { ConnectorInstance, Flow, Organization, OrganizationVault, OrgVaultStatusENUM, Trigger, TriggerKindENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { TriggerMessageIngest, type IngestMessage } from './triggerMessageIngest.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { withTimeout } from '../../shared/withTimeout.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { VAULT_LOCK_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';
import { type FanoutSubscription, RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';

/**
 * Mirrors runner's streaming trigger contract
 * (runner/dist/engine/triggers/streaming/types) — kept local to avoid
 * importing runner dist for pure types, but MUST stay structurally identical
 * or registered runner stream functions won't assign to the map (same
 * convention as PollFunction in triggerPollScheduler.service.ts).
 */
export interface StreamOptions {
  signal: AbortSignal;
  onMessage: (msg: IngestMessage) => Promise<void>;
}

export interface StreamSession {
  stop(): Promise<void>;
  done: Promise<void>;
}

export type StreamFunction = (config: { vendor: string; componentName: string; config: Record<string, unknown> }, creds: unknown, opts: StreamOptions) => Promise<StreamSession>;

/**
 * Cross-replica propagation latency for trigger CRUD = one sweep interval.
 * Number(env)-fail-open sweep: a malformed value used to silently resolve to
 * NaN (`setInterval(fn, NaN)` fires effectively immediately/uncontrolled).
 * Refuse to boot on a bad operator-set value instead.
 */
const STREAM_RECONCILE_INTERVAL_MS = requirePosIntEnv('STREAM_RECONCILE_INTERVAL_MS', process.env.STREAM_RECONCILE_INTERVAL_MS, 60_000);
const RESTART_BACKOFF_BASE_MS = 5_000;
const RESTART_BACKOFF_CAP_MS = 300_000;
/** A session healthy this long resets its crash-backoff counter. */
const RESTART_HEALTHY_RESET_MS = 600_000;
/** How long one reconcile waits for a vendor to start or stop a session. */
const VENDOR_CALL_WAIT_MS = 15_000;

interface DesiredTrigger {
  triggerId: string;
  organizationId: string;
  flowId: string;
  vertexId: string;
  config: Record<string, unknown>;
  configHash: string;
}

interface ManagedSession {
  abort: AbortController;
  session: StreamSession | null;
  configHash: string;
  startedAtMs: number;
  stopping: boolean;
}

/**
 * Owns long-lived streaming trigger sessions (Kafka consumers) on THIS
 * replica. Every replica runs a session per enabled STREAMING trigger; the
 * vendor's own coordination (Kafka consumer groups) splits work across
 * replicas — no lease code here (RUNNER-PERF-007).
 *
 * Convergence model: `reconcile()` is the single state-convergence function.
 * The periodic sweep is the PRIMARY cross-replica mechanism (KFEventEmitterV2
 * is in-process only); trigger.* event handlers are just the fast path on the
 * replica that handled the CRUD. Crash restarts re-enter through reconcile()
 * after a backoff gate so a since-disabled trigger is never resurrected.
 */
@Injectable()
export class TriggerStreamRuntime implements OnApplicationBootstrap {
  private readonly logger = new Logger(TriggerStreamRuntime.name);
  private readonly streamFunctions = new Map<string, StreamFunction>();
  private readonly sessions = new Map<string, ManagedSession>();
  /** triggerId → pending crash-restart backoff timer; reconcile skips these. */
  private readonly pendingRestarts = new Map<string, NodeJS.Timeout>();
  private readonly restartAttempts = new Map<string, number>();
  private reconcileTimer: NodeJS.Timeout | null = null;
  private vaultLocks: FanoutSubscription | null = null;
  private reconciling = false;
  private reconcileQueued = false;
  private shuttingDown = false;

  constructor(
    // The primary, not a replica: a vault lock counts from the moment it commits.
    @InjectRepository(Trigger)
    private readonly triggers: Repository<Trigger>,
    private readonly connectorInstanceInternal: ConnectorInstanceInternalService,
    private readonly ingest: TriggerMessageIngest,
    private readonly shutdownCoordinator: ShutdownCoordinator,
    private readonly bus: RedisFanoutBus,
  ) {}

  /** Called by connector modules at startup. Key format: `vendor.componentName`. */
  registerStreamFunction(vendor: string, componentName: string, fn: StreamFunction): void {
    const key = `${vendor}.${componentName}`;
    this.streamFunctions.set(key, fn);
    this.logger.log(`Registered stream function: ${key}`);
  }

  async onApplicationBootstrap(): Promise<void> {
    // A `consumer`, not an `onApplicationShutdown` hook: a message being ingested
    // enqueues a run, so sessions must stop while the run queues are still open.
    // Nothing to force — a vendor `stop()` that hangs is simply left behind.
    this.shutdownCoordinator.register({ label: 'stream:triggers', phase: 'consumer', close: () => this.stopAll(), force: () => undefined });
    await this.reconcile().catch((err: unknown) => this.logger.error('Initial stream reconcile failed', { err }));
    this.reconcileTimer = setInterval(() => {
      void this.reconcile().catch((err: unknown) => this.logger.error('Stream reconcile sweep failed', { err }));
    }, STREAM_RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
    // Every server hears of a vault lock at once. Without Redis the sweep finds it.
    this.vaultLocks = this.bus.subscribe(VAULT_LOCK_FANOUT_CHANNEL, () => this.onTriggerMutated());
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.vaultLocks?.unsubscribe();
    for (const timer of this.pendingRestarts.values()) clearTimeout(timer);
    this.pendingRestarts.clear();
    await Promise.all([...this.sessions.keys()].map((triggerId) => this.stopSession(triggerId)));
  }

  /**
   * Fast path: a trigger CRUD on THIS replica converges immediately instead
   * of waiting for the sweep. Other replicas converge on their next sweep.
   */
  @OnEvent('trigger.created')
  @OnEvent('trigger.updated')
  @OnEvent('trigger.deleted')
  @OnEvent('trigger.disabled')
  @OnEvent('organization.updated') // may have been suspended or reactivated
  onTriggerMutated(): void {
    void this.reconcile().catch((err: unknown) => this.logger.error('Event-driven stream reconcile failed', { err }));
  }

  /** Single convergence function: desired DB state → local session map. */
  async reconcile(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.reconciling) {
      this.reconcileQueued = true;
      return;
    }
    this.reconciling = true;
    try {
      const desired = await this.loadDesired();

      // Stop sessions that are no longer desired or whose config changed.
      for (const [triggerId, managed] of [...this.sessions]) {
        const want = desired.get(triggerId);
        if (!want || want.configHash !== managed.configHash) {
          await this.boundVendorCall(this.stopSession(triggerId), triggerId, 'stop');
        }
      }

      // Start missing sessions — except those in a crash-backoff window.
      for (const [triggerId, want] of desired) {
        if (this.shuttingDown) return;
        if (this.sessions.has(triggerId) || this.pendingRestarts.has(triggerId)) continue;
        await this.boundVendorCall(this.startSession(want), triggerId, 'start');
      }
    } finally {
      this.reconciling = false;
      if (this.reconcileQueued) {
        this.reconcileQueued = false;
        void this.reconcile().catch((err: unknown) => this.logger.error('Queued stream reconcile failed', { err }));
      }
    }
  }

  /**
   * One customer's broker must not hold up everybody's reconcile. The call goes on
   * by itself: a session that is still starting is in `sessions`, so it is neither
   * started twice nor forgotten.
   */
  private async boundVendorCall(call: Promise<void>, triggerId: string, what: 'start' | 'stop'): Promise<void> {
    await withTimeout(call, VENDOR_CALL_WAIT_MS, () => this.logger.warn(`Stream session ${what} takes long, not waiting for it`, { triggerId }));
  }

  private async loadDesired(): Promise<Map<string, DesiredTrigger>> {
    const rows = await this.triggers
      .createQueryBuilder('trigger')
      .comment('@cross-org: stream runtime reconciles all orgs')
      .innerJoin(Flow, 'flow', 'flow.flowId = trigger.flowId AND flow.deletedDate IS NULL')
      // A suspended organization starts no runs, so leave its messages with the
      // vendor: the consumer stops on this sweep and resumes from its offset later.
      .innerJoin(Organization, 'org', 'org.organizationId = trigger.organizationId AND org.isActive = true')
      // An open consumer holds decrypted credentials, so it ends when the vault is
      // locked (svc-903-03) and resumes from its offset after the unlock.
      .leftJoin(OrganizationVault, 'vault', 'vault.organizationId = trigger.organizationId AND vault.status = :locked', { locked: OrgVaultStatusENUM.LOCKED })
      .leftJoin(ConnectorInstance, 'conn', `conn.organizationId = trigger.organizationId AND CAST(conn.connectorInstanceId AS text) = trigger.config->>'connectorInstanceId'`)
      .where('trigger.kind = :kind', { kind: TriggerKindENUM.STREAMING })
      .andWhere('trigger.enabled = true')
      .andWhere('(vault.organizationId IS NULL OR conn.secretRefId IS NULL)')
      .select(['trigger.triggerId', 'trigger.organizationId', 'trigger.flowId', 'trigger.vertexId', 'trigger.config'])
      .getRawMany<{
        trigger_triggerId: string;
        trigger_organizationId: string;
        trigger_flowId: string;
        trigger_vertexId: string;
        trigger_config: Record<string, unknown> | null;
      }>();

    const desired = new Map<string, DesiredTrigger>();
    for (const r of rows) {
      const config = r.trigger_config ?? {};
      desired.set(r.trigger_triggerId, {
        triggerId: r.trigger_triggerId,
        organizationId: r.trigger_organizationId,
        flowId: r.trigger_flowId,
        vertexId: r.trigger_vertexId,
        config,
        configHash: createHash('sha256').update(JSON.stringify(config)).digest('hex'),
      });
    }
    return desired;
  }

  private async startSession(t: DesiredTrigger): Promise<void> {
    const vendor = typeof t.config['vendor'] === 'string' ? t.config['vendor'] : undefined;
    const componentName = typeof t.config['componentName'] === 'string' ? t.config['componentName'] : undefined;
    if (!vendor || !componentName) {
      this.logger.warn('STREAMING trigger config missing vendor or componentName — skipping', { triggerId: t.triggerId });
      return;
    }
    const fn = this.streamFunctions.get(`${vendor}.${componentName}`);
    if (!fn) {
      this.logger.warn('No stream function registered for key — skipping', { triggerId: t.triggerId, key: `${vendor}.${componentName}` });
      return;
    }

    const abort = new AbortController();
    const managed: ManagedSession = { abort, session: null, configHash: t.configHash, startedAtMs: Date.now(), stopping: false };
    this.sessions.set(t.triggerId, managed);

    try {
      let creds: unknown = null;
      const connectorInstanceId = typeof t.config['connectorInstanceId'] === 'string' ? t.config['connectorInstanceId'] : undefined;
      if (connectorInstanceId) {
        // G2-equivalent: scope resolution to the trigger's org so a session can
        // never resolve another tenant's connector instance.
        creds = await this.connectorInstanceInternal.resolveCredentialsEnvelope(connectorInstanceId, t.organizationId);
      }

      // RUN-BUG-061: fold triggerId into the stream-function config so the
      // runner's default kafka consumer-group derivation can distinguish two
      // otherwise-identically-configured triggers (same connectorInstance +
      // topic, different flow/vertex) — without it, both bind the SAME
      // default group id and the broker silently splits the topic's
      // partitions between them. Spread onto a NEW object rather than
      // mutating t.config: configHash (used by reconcile()'s change
      // detection above) was already computed from the pristine authored
      // config, and must keep describing only what the user configured, not
      // this injected identity field.
      const session = await fn({ vendor, componentName, config: { ...t.config, triggerId: t.triggerId } }, creds, {
        signal: abort.signal,
        onMessage: async (msg) => {
          await this.ingest.ingest({ triggerId: t.triggerId, organizationId: t.organizationId, flowId: t.flowId, vertexId: t.vertexId }, msg, RunTriggerENUM.STREAMING);
        },
      });
      managed.session = session;
      if (managed.stopping) {
        // Stopped while it was still starting, when there was no session to stop yet.
        await session.stop();
        return;
      }
      this.watchSession(t.triggerId, managed, session);
      this.logger.log('Stream session started', { triggerId: t.triggerId, key: `${vendor}.${componentName}` });
    } catch (err) {
      // Stopped, and perhaps replaced, while it was starting.
      if (this.sessions.get(t.triggerId) !== managed) return;
      this.sessions.delete(t.triggerId);
      this.logger.error('Stream session failed to start', { err, triggerId: t.triggerId });
      this.scheduleRestart(t.triggerId, managed);
    }
  }

  private watchSession(triggerId: string, managed: ManagedSession, session: StreamSession): void {
    session.done.then(
      () => {
        // Graceful stop — either we initiated it (stopping=true) or the vendor
        // implementation shut down cleanly on abort. Nothing to do.
      },
      (err: unknown) => {
        if (managed.stopping || this.shuttingDown) return;
        this.sessions.delete(triggerId);
        this.logger.error('Stream session crashed', { err, triggerId });
        this.scheduleRestart(triggerId, managed);
      },
    );
  }

  /**
   * Backoff gate, not a restart: after the delay the trigger re-enters
   * reconcile(), which re-reads the DB — a since-disabled/deleted trigger is
   * never resurrected, and config changes are picked up on restart.
   */
  private scheduleRestart(triggerId: string, managed: ManagedSession): void {
    if (this.shuttingDown) return;
    const healthyMs = Date.now() - managed.startedAtMs;
    const attempts = healthyMs >= RESTART_HEALTHY_RESET_MS ? 0 : (this.restartAttempts.get(triggerId) ?? 0);
    const backoff = Math.min(RESTART_BACKOFF_CAP_MS, RESTART_BACKOFF_BASE_MS * 2 ** attempts);
    const delay = backoff + Math.floor(Math.random() * 0.2 * backoff);
    this.restartAttempts.set(triggerId, attempts + 1);
    this.logger.warn('Scheduling stream session restart', { triggerId, attempt: attempts + 1, delayMs: delay });
    const timer = setTimeout(() => {
      this.pendingRestarts.delete(triggerId);
      void this.reconcile()
        .catch((err: unknown) => this.logger.error('Restart-driven stream reconcile failed', { err, triggerId }))
        .finally(() => {
          // If the trigger disappeared (deleted/disabled) while it sat in its
          // backoff window, reconcile() just found it in neither sessions nor
          // desired — nothing else will ever clear its counter. Only clear it
          // when no NEW restart was scheduled during this reconcile: a fresh
          // scheduleRestart() call (crash-loop-on-start) already re-armed
          // restartAttempts with the escalated value, which must survive.
          if (!this.sessions.has(triggerId) && !this.pendingRestarts.has(triggerId)) {
            this.restartAttempts.delete(triggerId);
          }
        });
    }, delay);
    timer.unref?.();
    this.pendingRestarts.set(triggerId, timer);
  }

  private async stopSession(triggerId: string): Promise<void> {
    const managed = this.sessions.get(triggerId);
    if (!managed) return;
    managed.stopping = true;
    this.sessions.delete(triggerId);
    this.restartAttempts.delete(triggerId);
    managed.abort.abort();
    try {
      await managed.session?.stop();
    } catch (err) {
      this.logger.warn('Stream session stop failed', { err, triggerId });
    }
  }
}
