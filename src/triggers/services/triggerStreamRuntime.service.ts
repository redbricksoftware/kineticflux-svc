import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash } from 'node:crypto';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, ConnectorInstance, Flow, Organization, OrganizationVault, OrgVaultStatusENUM, Trigger, TriggerKindENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { TriggerMessageIngest, type IngestMessage } from './triggerMessageIngest.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { KeyedLimiter } from '../../shared/keyedLimiter.js';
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
  /**
   * A message that is too large for this process, without its body, and a sentence for the user. The stream goes past it
   * for good once this resolves, so its position must be stored by then.
   */
  onRefused?: (msg: IngestMessage, reason: string) => Promise<void>;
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
/**
 * Starts and stops that run at the same time, in all and per organization. A dead broker
 * takes its time to say nothing: one after another, a hundred of them would hold up
 * every other customer's triggers for 25 minutes.
 */
const VENDOR_CALLS_AT_ONCE = 10;
const VENDOR_CALLS_PER_ORG = 2;
/** After this a start or stop goes on by itself and gives its place to the next. */
const VENDOR_CALL_WAIT_MS = 15_000;
/** After this a start is given up and tried again with backoff: it may never return. */
const START_GIVE_UP_MS = 60_000;
/** Messages that are left out within this time share an alert. */
const SKIPPED_ALERT_MERGE_MS = 60 * 60_000;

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
  organizationId: string;
  /** The start, once it has begun. Never rejects. */
  opening: Promise<void> | null;
  session: StreamSession | null;
  configHash: string;
  startedAtMs: number;
  /**
   * Final: from here on it takes no message, and a session that still comes out of its
   * start is stopped at once. Whoever is in `sessions` then is somebody else.
   */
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
 *
 * A reconcile only decides; it does not wait for the vendors before the next one may
 * decide. A trigger has its entry in `sessions` from the decision on, so it is not
 * started twice, and a new session waits until the one before it has left.
 */
@Injectable()
export class TriggerStreamRuntime implements OnApplicationBootstrap {
  private readonly logger = new Logger(TriggerStreamRuntime.name);
  private readonly streamFunctions = new Map<string, StreamFunction>();
  private readonly sessions = new Map<string, ManagedSession>();
  /** triggerId → pending crash-restart backoff timer; reconcile skips these. */
  private readonly pendingRestarts = new Map<string, NodeJS.Timeout>();
  private readonly restartAttempts = new Map<string, number>();
  /** triggerId → end of its earlier session, for as long as a new one waits for that. */
  private readonly leaving = new Map<string, Promise<void>>();
  private readonly vendorCalls = new KeyedLimiter(VENDOR_CALLS_AT_ONCE, VENDOR_CALLS_PER_ORG);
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
    private readonly alerts: AlertService,
  ) {}

  /** Called by connector modules at startup. Key format: `vendor.componentName`. */
  registerStreamFunction(vendor: string, componentName: string, fn: StreamFunction): void {
    const key = `${vendor}.${componentName}`;
    this.streamFunctions.set(key, fn);
    this.logger.log(`Registered stream function: ${key}`);
  }

  onApplicationBootstrap(): void {
    // A `consumer`, not an `onApplicationShutdown` hook: a message being ingested
    // enqueues a run, so sessions must stop while the run queues are still open.
    // Nothing to force — a vendor `stop()` that hangs is simply left behind.
    this.shutdownCoordinator.register({ label: 'stream:triggers', phase: 'consumer', close: () => this.stopAll(), force: () => undefined });
    // Not awaited: the replica can serve before every broker has answered.
    void this.reconcile().catch((err: unknown) => this.logger.error('Initial stream reconcile failed', { err }));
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
    await Promise.all([...this.sessions].map(([triggerId, managed]) => this.callStop(triggerId, this.dismiss(triggerId, managed))));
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

  /**
   * Single convergence function: desired DB state → local session map. Resolves when
   * every start and stop it caused is done, or goes on by itself.
   */
  async reconcile(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.reconciling) {
      this.reconcileQueued = true;
      return;
    }
    this.reconciling = true;
    let work: Array<Promise<void>>;
    try {
      const desired = await this.loadDesired();
      if (this.shuttingDown) return;
      work = this.converge(desired);
    } finally {
      this.reconciling = false;
      if (this.reconcileQueued) {
        this.reconcileQueued = false;
        void this.reconcile().catch((err: unknown) => this.logger.error('Queued stream reconcile failed', { err }));
      }
    }
    await Promise.all(work);
  }

  /** Synchronous, so that two reconciles never decide about the same trigger at once. */
  private converge(desired: Map<string, DesiredTrigger>): Array<Promise<void>> {
    const work: Array<Promise<void>> = [];

    // Stop sessions that are no longer desired or whose config changed.
    for (const [triggerId, managed] of [...this.sessions]) {
      const want = desired.get(triggerId);
      if (!want || want.configHash !== managed.configHash) work.push(this.stopSession(triggerId, managed));
    }

    // Start missing sessions — except those in a crash-backoff window.
    for (const [triggerId, want] of desired) {
      if (this.sessions.has(triggerId) || this.pendingRestarts.has(triggerId)) continue;
      work.push(this.startSession(want));
    }

    // Deleted or disabled while it sat in its backoff window: nobody else clears these.
    for (const triggerId of [...this.restartAttempts.keys()]) {
      if (!desired.has(triggerId) && !this.pendingRestarts.has(triggerId)) this.restartAttempts.delete(triggerId);
    }
    return work;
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

    const managed: ManagedSession = { abort: new AbortController(), organizationId: t.organizationId, opening: null, session: null, configHash: t.configHash, startedAtMs: Date.now(), stopping: false };
    this.sessions.set(t.triggerId, managed);
    await this.leaving.get(t.triggerId);
    if (managed.stopping) return;
    // Those that failed before come after those not tried yet.
    await this.vendorCalls.run(
      t.organizationId,
      async () => {
        if (managed.stopping) return;
        managed.startedAtMs = Date.now();
        managed.opening = this.openSession(t, `${vendor}.${componentName}`, fn, managed);
        const giveUp = setTimeout(() => this.giveUpStart(t.triggerId, managed), START_GIVE_UP_MS);
        giveUp.unref?.();
        void managed.opening.then(() => clearTimeout(giveUp));
        await withTimeout(managed.opening, VENDOR_CALL_WAIT_MS, () => this.logger.warn('Stream session start takes long, not waiting for it', { triggerId: t.triggerId }));
      },
      this.restartAttempts.get(t.triggerId) ?? 0,
    );
  }

  private async openSession(t: DesiredTrigger, key: string, fn: StreamFunction, managed: ManagedSession): Promise<void> {
    const { vendor, componentName } = t.config as { vendor: string; componentName: string };
    try {
      let creds: unknown = null;
      const connectorInstanceId = typeof t.config['connectorInstanceId'] === 'string' ? t.config['connectorInstanceId'] : undefined;
      if (connectorInstanceId) {
        // G2-equivalent: scope resolution to the trigger's org so a session can
        // never resolve another tenant's connector instance.
        creds = await this.connectorInstanceInternal.resolveCredentialsEnvelope(connectorInstanceId, t.organizationId);
        if (managed.stopping) return;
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
      // these injected identity fields.
      // organizationId: the triggers of one organization share its part of the memory
      // that the runner allows for Kafka replies.
      const session = await fn({ vendor, componentName, config: { ...t.config, triggerId: t.triggerId, organizationId: t.organizationId } }, creds, {
        signal: managed.abort.signal,
        onMessage: async (msg) => {
          // Not ingested, so it stays with the vendor for the session that comes after.
          if (managed.stopping) throw new Error('The stream session was stopped');
          await this.ingest.ingest({ triggerId: t.triggerId, organizationId: t.organizationId, flowId: t.flowId, vertexId: t.vertexId }, msg, RunTriggerENUM.STREAMING);
        },
        onRefused: async (msg, reason) => {
          if (managed.stopping) throw new Error('The stream session was stopped');
          await this.reportSkipped(t, vendor, msg, reason);
        },
      });
      managed.session = session;
      if (managed.stopping) {
        // Stopped while it was still starting, when there was no session to stop yet.
        await session.stop();
        return;
      }
      this.watchSession(t.triggerId, managed, session);
      this.logger.log('Stream session started', { triggerId: t.triggerId, key });
    } catch (err) {
      // Stopped, and perhaps replaced, while it was starting.
      if (managed.stopping) return;
      this.sessions.delete(t.triggerId);
      this.logger.error('Stream session failed to start', { err, triggerId: t.triggerId });
      this.scheduleRestart(t.triggerId, managed);
    }
  }

  /**
   * The alert is all that is left of a message once its stream has gone past it. So this fails if the alert
   * cannot be stored, and each message has its line in it, whatever else is reported in the same hour.
   */
  private async reportSkipped(t: DesiredTrigger, vendor: string, msg: IngestMessage, reason: string): Promise<void> {
    const { topic, partition, offset } = msg.metadata ?? {};
    this.logger.warn('A stream message was refused; the stream goes on after it', { triggerId: t.triggerId, organizationId: t.organizationId, messageId: msg.id, reason });
    await this.alerts.create({
      organizationId: t.organizationId,
      kind: AlertKindENUM.DLQ_DEPTH,
      severity: AlertSeverityENUM.ERROR,
      title: `Messages from ${vendor} were left out of a flow`,
      body: 'These messages started no run, and will not come again. They are still in the topic for as long as it keeps them:',
      entry: `Topic ${topic ?? '?'}, partition ${partition ?? '?'}, offset ${offset ?? msg.id}: ${reason}`,
      source: AlertSourceENUM.FLOW,
      // Not the flow: another alert about its messages would be merged with this one.
      sourceId: t.triggerId,
      impact: { flowId: t.flowId, triggerId: t.triggerId, sampleMessageId: msg.id },
      debounceMs: SKIPPED_ALERT_MERGE_MS,
    });
  }

  /** The vendor ignores its connection timeouts, or has none. */
  private giveUpStart(triggerId: string, managed: ManagedSession): void {
    if (managed.stopping || managed.session) return;
    this.logger.error('Stream session did not start in time; giving it up', { triggerId, afterMs: START_GIVE_UP_MS });
    this.dismiss(triggerId, managed);
    void this.setLeaving(triggerId, managed, Promise.resolve());
    this.scheduleRestart(triggerId, managed);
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
      void this.reconcile().catch((err: unknown) => this.logger.error('Restart-driven stream reconcile failed', { err, triggerId }));
    }, delay);
    timer.unref?.();
    this.pendingRestarts.set(triggerId, timer);
  }

  private async stopSession(triggerId: string, managed: ManagedSession): Promise<void> {
    this.restartAttempts.delete(triggerId);
    // At once, whatever the queue for the vendor calls looks like.
    const session = this.dismiss(triggerId, managed);
    const stopped = session
      ? this.vendorCalls.run(managed.organizationId, () => withTimeout(this.callStop(triggerId, session), VENDOR_CALL_WAIT_MS, () => this.logger.warn('Stream session stop takes long, not waiting for it', { triggerId })), -1)
      : Promise.resolve();
    await this.setLeaving(triggerId, managed, stopped);
  }

  /** From here on `managed` takes no message, and its trigger is free for another session. */
  private dismiss(triggerId: string, managed: ManagedSession): StreamSession | null {
    managed.stopping = true;
    this.sessions.delete(triggerId);
    managed.abort.abort();
    return managed.session;
  }

  private async callStop(triggerId: string, session: StreamSession | null): Promise<void> {
    try {
      await session?.stop();
    } catch (err) {
      this.logger.warn('Stream session stop failed', { err, triggerId });
    }
  }

  /** A start that does not react to its abort is waited for only so long, or it would never be retried. */
  private setLeaving(triggerId: string, managed: ManagedSession, stopped: Promise<void>): Promise<void> {
    const opened = withTimeout(managed.opening ?? Promise.resolve(), VENDOR_CALL_WAIT_MS, () => undefined);
    const left = Promise.all([this.leaving.get(triggerId), opened, stopped]).then(() => {
      if (this.leaving.get(triggerId) === left) this.leaving.delete(triggerId);
    });
    this.leaving.set(triggerId, left);
    return left;
  }
}
