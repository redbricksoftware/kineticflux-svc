import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import * as opentelemetry from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import type { LlmUsageWireDTO, RunEvent } from '@kineticflux/shared-dto';
import type { ConnectorApiCallWireDTO } from '@kineticflux/shared-dto/runs/connectorApiCallWire.dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { computeCostMicrosLocal } from '../../cost/compute-cost-micros.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { DROPPED_USAGE_REASON, DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService, UsageResultInput } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isPermanentTokenSvcError, tokenSvcStatus } from '../../token-svc/tokenSvcErrorClass.js';
import { connectorUsageIdempotencyKey, eventSeqToken, usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { StepTraceFlushService } from './stepTraceFlush.service.js';
import { RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY, XGROUP_CREATE_TIMEOUT_MS, isRunEventsConsumerEnabled } from '../runEvents.constants.js';
import { forceDisconnectClient, isRedisReady } from '../../shared/redisShutdownGuard.js';
import { withTimeout } from '../../shared/withTimeout.js';
import { xreadgroup, xpendingIdle, xclaim, xack } from './redisStreamHelpers.js';

// Re-exported from the leaf constants module (see runEvents.constants.ts for
// why) so existing importers of these names from this file keep working.
export { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY } from '../runEvents.constants.js';

/** Sentinel distinguishing "XGROUP CREATE hit the boot deadline" from its `void` success. */
const XGROUP_CREATE_TIMED_OUT = Symbol('xgroup-create-timed-out');

const READ_BLOCK_MS = 5_000;
const READ_BATCH_SIZE = 100;

/** How often a reaper sweep is SCHEDULED. Overlapping ticks are dropped (see `startReaperSweep`). */
const REAPER_INTERVAL_MS = requirePosIntEnv('RUN_EVENTS_REAPER_INTERVAL_MS', process.env.RUN_EVENTS_REAPER_INTERVAL_MS, 60_000);

/**
 * How long an entry must sit un-ACKed before the reaper treats its consumer as
 * dead and claims it.
 *
 * This is now also the RETRY INTERVAL, which it was not before: XCLAIM resets an
 * entry's idle clock, so a claimed-and-failed entry is not sweepable again for
 * another full threshold. Previously nothing claimed, the idle clock never
 * reset, and the entry was re-attempted on every 60s tick — which burned all
 * three retries inside three minutes and dead-lettered the whole in-flight
 * backlog during a Postgres blip barely longer than that. Spacing retries by
 * the idle threshold instead gives a transient outage ~15 minutes to clear.
 */
const PENDING_IDLE_THRESHOLD_MS = requirePosIntEnv('RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS', process.env.RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS, 5 * 60 * 1_000);

/** Entries examined per sweep. */
const REAPER_BATCH_SIZE = requirePosIntEnv('RUN_EVENTS_REAPER_BATCH_SIZE', process.env.RUN_EVENTS_REAPER_BATCH_SIZE, 100);

/**
 * How many times the reaper may re-attempt one entry before dead-lettering it.
 *
 * Compared against the PEL's own delivery counter, which starts at 1 for the
 * original XREADGROUP delivery and is incremented by each of our claims — so
 * `deliveryCount > MAX_REAPER_RETRIES` first holds on the sweep that follows the
 * 3rd reaper attempt.
 */
const MAX_REAPER_RETRIES = requirePosIntEnv('RUN_EVENTS_REAPER_MAX_RETRIES', process.env.RUN_EVENTS_REAPER_MAX_RETRIES, 3);

/**
 * BUG-QA-5: how long ONE stream entry may take before it is logged as slow.
 *
 * A healthy entry is a few milliseconds — one upsert transaction, occasionally a
 * token-svc post. 5s is far outside that band while staying well under the
 * transaction budget in `flowRunVertexResult.service.ts`
 * (`VERTEX_UPSERT_STATEMENT_TIMEOUT_MS`), so a genuinely stuck entry gets warned
 * about BEFORE Postgres cancels it — the warning and the eventual failure are
 * two separate signals, and the first is the one that explains the second.
 *
 * Override with `RUN_EVENT_SLOW_ENTRY_WARN_MS`.
 */
const RUN_EVENT_SLOW_ENTRY_WARN_MS = requirePosIntEnv('RUN_EVENT_SLOW_ENTRY_WARN_MS', process.env.RUN_EVENT_SLOW_ENTRY_WARN_MS, 5_000);

/**
 * How one entry ended. `dropped` = ACKed without a DB write (malformed,
 * unparseable, or a content-category event); `failed` = left un-ACKed for the
 * reaper. A metric attribute, so the value set must stay small and closed.
 */
type EntryOutcome = 'ok' | 'dropped' | 'failed';

const TIER_KEY_VALUES: ReadonlySet<string> = new Set<string>(Object.values(TierKeyENUM));

/** Mirrors `PostAdminUsageDTO.tierVersion`'s `@MaxLength(16)`. */
const MAX_TIER_VERSION_LENGTH = 16;

/** The billing identity svc is willing to assert for one usage record. */
export interface BillingIdentity {
  providerSource: ProviderSourceENUM;
  tierKey: TierKeyENUM | null;
  tierVersion: string | null;
  /** True when a PRESENT wire value had to be thrown away — worth a log line. */
  degraded: boolean;
}

/**
 * Decide what svc will bill a usage record as, from wire fields nothing has
 * validated.
 *
 * `LlmUsageWireDTO` is a plain interface carried as JSON on a Redis stream, so
 * every field here is attacker- or bug-shaped input at runtime regardless of its
 * compile-time type. `providerSource` has been an explicit allowlist since
 * SVC-DIAG-16; `tierKey` was still a bare `as TierKeyENUM` cast two lines below
 * the comment explaining why that was unacceptable, and `tierVersion` was not
 * checked at all.
 *
 * The cast had a concrete cost, not just an untidy one. token-svc's
 * `PostAdminUsageDTO` declares `@IsEnum(TierKeyENUM)` on tierKey and
 * `@IsString() @MaxLength(16)` on tierVersion, so a malformed value came back as
 * a 400 — a PERMANENT rejection, which since ROULETTE-2B parks a durable reject
 * record rather than retrying. Replaying that record re-submits the same
 * malformed body and 400s again, so the usage was unbillable AND the record
 * unclearable.
 *
 * An unusable tier identity degrades the WHOLE identity to the waived default
 * rather than only dropping the bad field: `tierKey`/`tierVersion` are what
 * token-svc prices a KF_TIER charge from, so forwarding KF_TIER without them
 * asks it to charge an amount svc cannot name. Same judgement as an
 * unrecognized providerSource — for a billing identity svc cannot independently
 * verify, failing toward "we don't charge" is the only safe direction.
 *
 * An ABSENT pair is left absent for a NON-KF_TIER source (a BYO client legally
 * omits both). A KF_TIER source is different: token-svc prices the charge from
 * the pair and hard-400s a KF_TIER record missing either field, so a KF_TIER
 * wire without BOTH is waived to BYO rather than forwarded (see below).
 */
export function resolveBillingIdentity(wire: { providerSource?: string; tierKey?: string; tierVersion?: string }): BillingIdentity {
  const waived: BillingIdentity = { providerSource: ProviderSourceENUM.BYO, tierKey: null, tierVersion: null, degraded: true };

  // A tier value that is PRESENT but fails validation is unusable — waive the
  // whole identity (same direction as an unverifiable providerSource). Absence is
  // NOT a validation failure here; whether an absent field is permissible depends
  // on the billing source and is decided below.
  const tierKeyPresentInvalid = wire.tierKey !== undefined && !(typeof wire.tierKey === 'string' && TIER_KEY_VALUES.has(wire.tierKey));
  const tierVersionPresentInvalid = wire.tierVersion !== undefined && !(typeof wire.tierVersion === 'string' && wire.tierVersion.length > 0 && wire.tierVersion.length <= MAX_TIER_VERSION_LENGTH);
  if (tierKeyPresentInvalid || tierVersionPresentInvalid) return waived;

  // SVC-DIAG-16: an explicit allowlist of the only value the runner can
  // legitimately produce. PLATFORM/PLATFORM_COST_CENTER are svc-originated and
  // consume credits at actual cost, so honoring either off the wire would let a
  // runner bug bill an org for spend its own BYO key already paid for.
  const isKfTier = wire.providerSource === ProviderSourceENUM.KF_TIER;

  // KF_TIER is the ONLY source token-svc prices from the tier pair, and it
  // hard-400s a KF_TIER usage record missing either field ("KF_TIER usage
  // requires both tierKey and tierVersion" — token-svc usage.service.ts). Since
  // ROULETTE-2B a 400 parks a durable reject record whose replay re-submits the
  // same tier-less body and 400s forever — the usage unbillable AND the record
  // unclearable, the exact outcome this function exists to prevent. So a KF_TIER
  // wire missing EITHER field is waived to BYO, not forwarded. The `=== undefined`
  // allowance is safe only for non-KF_TIER sources, which waive to BYO regardless.
  if (isKfTier && (wire.tierKey === undefined || wire.tierVersion === undefined)) return waived;

  const providerSource = isKfTier ? ProviderSourceENUM.KF_TIER : ProviderSourceENUM.BYO;
  return {
    providerSource,
    tierKey: (wire.tierKey ?? null) as TierKeyENUM | null,
    tierVersion: wire.tierVersion ?? null,
    degraded: wire.providerSource !== undefined && String(providerSource) !== wire.providerSource,
  };
}

/**
 * The events that end a vertex and carry what it was billed. A cancelled vertex is
 * one of them (D28): the provider charged for its calls all the same.
 */
const METERED_EVENT_TYPES: ReadonlySet<RunEvent['type']> = new Set(['vertex-built', 'vertex-failed', 'vertex-failed-handled', 'vertex-cancelled'] as const);

/**
 * `XREADGROUP`-driven persistence consumer. Reads the shared
 * `kf:run-events` stream, derives upsert inputs from each event, and
 * commits via `FlowRunVertexResultService.upsertFromEvent`. ACK only after
 * successful upsert; failures stay on the pending list and are retried by
 * the reaper.
 *
 * Multi-replica safe: each pod gets a unique consumer name, Redis
 * round-robins entries. The eventSeq guard in the upsert handles cross-pod
 * out-of-order delivery for the same (flowRunId, vertexId), and the reaper
 * XCLAIMs an entry before touching it so retries stay single-owner too
 * (see `reaperSweep`).
 */
@Injectable()
export class RunEventsConsumerService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RunEventsConsumerService.name);
  private readonly consumerName: string;
  private running = false;
  private shuttingDown = false;
  private readLoop: Promise<void> | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  /**
   * The sweep currently in flight, or null. One sweep at a time: a tick that
   * arrives while this is set is dropped rather than queued (see
   * `startReaperSweep`), and shutdown awaits it.
   */
  private sweeping: Promise<void> | null = null;
  private readonly meteringEventsCounter: Counter;
  private readonly meteringFailuresCounter: Counter;

  constructor(
    @Inject(RUN_EVENTS_CONSUMER_REDIS_CLIENT) private readonly redis: Redis,
    private readonly results: FlowRunVertexResultService,
    private readonly pricingCache: PricingCacheService,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly stepTraceFlush: StepTraceFlushService,
    private readonly droppedUsage: DroppedLlmUsageService,
    @InjectQueue('usage-retry') private readonly usageRetryQueue: Queue,
  ) {
    // Identifies this replica inside the consumer group. It no longer keys any
    // durable state — the reaper's retry budget lives on the group's own pending
    // list — so a rename (or an unset POD_NAME across a restart) costs nothing
    // beyond the entries this consumer still owned, which the next sweep claims.
    this.consumerName = process.env.POD_NAME ?? hostname();
    const meter = opentelemetry.metrics.getMeter('kineticflux-svc');
    this.meteringEventsCounter = meter.createCounter('kf_metering_events_total', { description: 'Total metering events processed' });
    this.meteringFailuresCounter = meter.createCounter('kf_metering_failures_total', { description: 'Total metering event failures' });
  }

  async onModuleInit(): Promise<void> {
    if (!isRunEventsConsumerEnabled()) {
      // Replica serves HTTP only — a dedicated metering replica (flag left on)
      // drains the stream. Also used by route-level e2e suites that boot
      // AppModule but must NOT let a background read loop forward a
      // cross-suite-leaked usage entry to token-svc (see runEvents.constants).
      this.logger.log('runEventsConsumer disabled (RUN_EVENTS_CONSUMER_ENABLED=false) — read loop + reaper not started');
      return;
    }
    // RES-SVC-2: bounded. See XGROUP_CREATE_TIMEOUT_MS for why an unbounded
    // await here is a silent boot hang rather than a crash. Continuing without
    // the group costs at most one recovery lap: runReadLoop's NOGROUP branch
    // below recreates it on the first tick after Redis returns.
    //
    // A rejection BEFORE the deadline still throws — a real Redis-level error
    // (WRONGTYPE, OOM) is a misconfiguration that SHOULD fail the boot, and is
    // not what a Redis outage produces on this client. A rejection AFTER the
    // deadline is discarded by withTimeout (verified, see its doc + spec),
    // which is what keeps this from crashing the process later.
    const groupInit = await withTimeout<void | typeof XGROUP_CREATE_TIMED_OUT>(this.ensureGroupExists(), XGROUP_CREATE_TIMEOUT_MS, () => XGROUP_CREATE_TIMED_OUT);
    if (groupInit === XGROUP_CREATE_TIMED_OUT) {
      this.logger.warn('kf_xgroup_create_timed_out', {
        stream: RUN_EVENTS_STREAM_KEY,
        group: RUN_EVENTS_CONSUMER_GROUP,
        timeoutMs: XGROUP_CREATE_TIMEOUT_MS,
        detail: 'XGROUP CREATE did not settle before the boot deadline (Redis unreachable?) — continuing so the HTTP port still binds; the read loop recreates the group on NOGROUP',
      });
    }
    this.running = true;
    this.readLoop = this.runReadLoop().catch((err) => {
      this.logger.error(`read loop crashed: ${(err as Error).message}`);
    });
    this.reaperTimer = setInterval(() => this.startReaperSweep(), REAPER_INTERVAL_MS);
    // Don't keep the event loop alive for the cron — process should exit
    // cleanly on SIGTERM regardless of timer state.
    this.reaperTimer.unref?.();
    this.logger.log(`runEventsConsumer started — consumer=${this.consumerName}`);
  }

  /**
   * Start one sweep, at most one at a time.
   *
   * A sweep is not bounded by the tick interval: it re-runs `processEntry` for
   * every claimed entry, and during the DB incident that produced the backlog
   * each of those can sit on the upsert statement timeout. A 100-entry sweep can
   * therefore outlive several 60s ticks, and the previous fire-and-forget
   * `void this.reaperSweep()` piled those ticks up — concurrent sweeps inside a
   * SINGLE pod, competing for the same entries and multiplying the load on the
   * database that was already the reason they were slow.
   *
   * Dropping an overlapping tick loses nothing: the sweep already in flight is
   * working the same pending list, and anything it does not reach is still
   * pending on the next tick.
   */
  private startReaperSweep(): void {
    if (this.sweeping) {
      this.logger.warn(`reaper sweep still in flight after ${REAPER_INTERVAL_MS}ms — skipping this tick`);
      return;
    }
    const sweep = this.reaperSweep()
      .catch((err) => this.logger.warn(`reaper sweep failed: ${(err as Error).message}`))
      .finally(() => {
        // Guard against clearing a LATER sweep's handle if this one settled late.
        if (this.sweeping === sweep) this.sweeping = null;
      });
    this.sweeping = sweep;
  }

  async onApplicationShutdown(): Promise<void> {
    this.running = false;
    // Read by the sweep loop between entries so an in-flight sweep stops
    // claiming new work instead of being abandoned mid-batch.
    this.shuttingDown = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    // This client has no `commandTimeout` (it issues blocking reads), so during
    // an outage whatever the loop or the sweep has parked on it never settles.
    // Ending the client rejects it, and both stop.
    if (!isRedisReady(this.redis)) this.abandonDrain();

    // The entry being processed finishes (it either ACKs or stays pending for a
    // successor to claim); awaiting keeps that decision from racing process exit.
    // On a quiet stream this also waits out the `XREADGROUP BLOCK` in flight.
    // No bound of its own: ShutdownCoordinator calls `abandonDrain()` at the
    // shared deadline, and a shorter one here would cut off healthy work.
    const draining = [this.readLoop, this.sweeping].filter((p) => p !== null);
    this.readLoop = null;
    this.sweeping = null;
    await Promise.allSettled(draining);
  }

  /** Ends the stream client, so anything still waiting on it rejects instead of holding shutdown open. */
  abandonDrain(): void {
    forceDisconnectClient(this.redis, RUN_EVENTS_CONSUMER_REDIS_CLIENT);
  }

  /** Idempotent — XGROUP CREATE swallows BUSYGROUP. */
  async ensureGroupExists(): Promise<void> {
    try {
      // `$` cursor = "from now on" — we don't replay history at startup.
      // MKSTREAM creates the stream if it doesn't exist (fresh deploys).
      // NOTE: recreating at `$` is LOSSY BY DESIGN — events already in the
      // stream before the group existed (or after it was deleted) are skipped.
      // The reaper retry path covers durable events; content/SSE events are
      // best-effort and acceptable to lose on a group-delete scenario.
      await this.redis.xgroup('CREATE', RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '$', 'MKSTREAM');
      this.logger.log(`created consumer group ${RUN_EVENTS_CONSUMER_GROUP} on ${RUN_EVENTS_STREAM_KEY}`);
    } catch (err) {
      const msg = String(err);
      if (!msg.includes('BUSYGROUP')) throw err;
    }
  }

  /**
   * Long-lived XREADGROUP loop. The `>` cursor delivers only new entries
   * never seen by this consumer group. BLOCK <ms> means the call returns
   * empty after the timeout if no new entries arrived, so the loop can
   * notice a shutdown signal in bounded time.
   */
  private async runReadLoop(): Promise<void> {
    while (this.running) {
      try {
        const result = await xreadgroup(this.redis, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, RUN_EVENTS_STREAM_KEY, READ_BATCH_SIZE, READ_BLOCK_MS);
        if (!result || result.length === 0) continue;

        const entries = result[0][1];
        for (const [id, fields] of entries) {
          await this.processEntry(id, fields);
          if (!this.running) return;
        }
      } catch (err) {
        // Shutting down: the read was cut off on purpose — don't log or back off.
        if (!this.running) return;
        const e = err as Error;
        this.logger.warn(`xreadgroup error: ${e.message}`);
        // NOGROUP = stream or group was deleted (Redis restart without
        // persistence, ops DEL, a misbehaving test). Recreate before the
        // backoff so we resume on the next tick instead of warning forever.
        if (e.message.includes('NOGROUP')) {
          try {
            await this.ensureGroupExists();
          } catch (createErr) {
            this.logger.warn(`failed to recreate consumer group: ${(createErr as Error).message}`);
          }
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }

  /**
   * Parse a single stream entry, attempt the upsert, ACK on success.
   * Failed entries are intentionally NOT ACKed — the reaper will retry them
   * after PENDING_IDLE_THRESHOLD_MS.
   *
   * BUG-QA-5: the whole body is timed and the duration recorded in a `finally`,
   * so an entry that throws is measured too — a slow FAILURE is exactly as
   * damaging to the entries queued behind it as a slow success, and previously
   * neither was observable at all.
   */
  async processEntry(id: string, fields: string[]): Promise<void> {
    const startedAtMs = Date.now();
    // Defaults describe the un-parseable case; every branch below narrows them.
    let eventType = 'unknown';
    let outcome: EntryOutcome = 'dropped';
    try {
      const eventIdx = fields.indexOf('event');
      if (eventIdx === -1) {
        // Malformed entry — ACK to drop it (no useful retry) and log.
        this.logger.warn(`entry ${id} missing 'event' field; ACKing to drop`);
        await this.ack(id);
        return;
      }
      const payload = fields[eventIdx + 1];
      let event: RunEvent;
      try {
        event = JSON.parse(payload) as RunEvent;
      } catch (err) {
        this.logger.warn(`entry ${id} JSON parse failed: ${(err as Error).message}; ACKing`);
        await this.ack(id);
        return;
      }
      eventType = event.type ?? 'unknown';

      // Content-category events (vertex-content-block) fan out to SSE clients
      // automatically via the shared Redis stream XREAD. No per-event DB write.
      if (event.category === 'content') {
        try {
          if (event.runId) await this.stepTraceFlush.noteContent(event.runId, id);
        } catch (err) {
          // Not acknowledged, so the reaper brings it again and the step trace is complete.
          outcome = 'failed';
          this.logger.warn(`content entry ${id} could not be noted: ${(err as Error).message}`);
          return;
        }
        await this.ack(id);
        return;
      }

      try {
        const eventSeq = parseEventSeqFromStreamId(id);
        const billingSeq = billingSeqOf(fields) ?? eventSeq;
        // Branch on whether the event carries LLM usage data. Supported on every
        // event that ends a vertex (METERED_EVENT_TYPES; spec §6.4 + 42-F1). `usage` is a LIST — one record per distinct billable
        // provider/model call on the vertex (e.g. RAG: an embedding model then a
        // chat model). Each record bills as its own token-svc line item; the
        // persisted per-vertex row stores the aggregate. The handled-error path
        // (vertex-failed-handled) is metered identically so tokens spent by a
        // vertex whose error was caught by an error-edge are not billed to nobody.
        const usageEvent = event as RunEvent & { usage?: LlmUsageWireDTO[]; vertexId?: string };
        const usageRecords = usageEvent.usage;
        const hasUsage = METERED_EVENT_TYPES.has(event.type) && Array.isArray(usageRecords) && usageRecords.length > 0 && this.isCostTrackingEnabled();

        let usageResult: UsageResultInput | undefined;
        if (hasUsage && usageRecords && usageEvent.vertexId) {
          // Resolve orgId from the snapshot cache (same lookup upsertFromEvent
          // will do internally). Pre-resolving here lets us pass it to token-svc.
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            const flowId = await this.results.getSnapshotCache().getFlowId(event.runId);
            const perRecord: UsageResultInput[] = [];
            for (let i = 0; i < usageRecords.length; i++) {
              perRecord.push(await this.resolveUsage(usageRecords[i], event.runId, usageEvent.vertexId, billingSeq, i, orgId, flowId, event.ts));
            }
            usageResult = { ...aggregateUsageResults(perRecord), billingSeq };
          } else {
            this.meterOrgUnresolved('llm', event.runId, eventType, usageRecords.length);
          }
        }

        await this.results.upsertFromEvent(event, eventSeq, usageResult);

        // Forward connector API call records to token-svc for usage tracking.
        // Gated on isCostTrackingEnabled() for the same reason the LLM usage
        // branch above is: the flag's job is to stop svc forwarding billable
        // usage to token-svc during a rollout or a revert, and a connector call
        // is billable usage. The asymmetry that used to sit here (LLM gated,
        // connector not) was an omission, not a decision — the flag predates
        // connector metering, and its spec (§10 of
        // 2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md)
        // only ever described the LLM branch, so there was no rationale to keep.
        // Also gated on the SAME terminal-event set as the LLM/dropped branches:
        // the runner only emits connectorApiCalls on terminal vertex events today,
        // so metering off any event carrying them was a latent hazard, not a live
        // one — this closes it consistently with the two sibling branches.
        const connectorEvent = event as RunEvent & { connectorApiCalls?: ConnectorApiCallWireDTO[] };
        if (METERED_EVENT_TYPES.has(event.type) && connectorEvent.connectorApiCalls && connectorEvent.connectorApiCalls.length > 0 && this.isCostTrackingEnabled()) {
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            await this.resolveConnectorUsage(connectorEvent.connectorApiCalls, orgId, event.runId);
          } else {
            this.meterOrgUnresolved('connector', event.runId, eventType, connectorEvent.connectorApiCalls.length);
          }
        }

        // Persist any billable LLM calls the runner couldn't emit for want of
        // provider/model (spec 2026-07-10-metering-silent-drop-observability).
        // Same terminal-event set as the usage branch above. Deliberately NOT
        // gated on isCostTrackingEnabled() (unlike the usage branch above) —
        // dropped-usage persistence is diagnostic observability, independent of
        // whether billing forwarding is on. Do not add the gate here.
        const droppedEvent = event as RunEvent & { droppedUsage?: DroppedLlmUsageWireDTO[] };
        if (METERED_EVENT_TYPES.has(event.type) && droppedEvent.droppedUsage && droppedEvent.droppedUsage.length > 0) {
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            const droppedCount = droppedEvent.droppedUsage.length;
            try {
              await this.droppedUsage.insertMany(orgId, event.runId, droppedEvent.droppedUsage);
            } catch (err) {
              // Best-effort, and the loss is PERMANENT: the entry is ACKed a few
              // lines below whether this succeeded or not, so these records do NOT
              // re-arrive on redelivery — the comment that used to claim they would
              // was simply wrong. The tradeoff is deliberate and matches this
              // branch's no-cost-gate posture: dropped-usage rows are diagnostic,
              // and holding a run event's ACK — blocking every later entry on this
              // serial consumer — to save a diagnostic row is the worse deal. What
              // the loss must not be is invisible, hence the counter.
              this.logger.warn(`dropped-usage persist failed — ${droppedCount} diagnostic record(s) lost permanently (entry is ACKed regardless)`, {
                run_id: event.runId,
                org_id: orgId,
                event_type: eventType,
                dropped_count: droppedCount,
                error: (err as Error).message,
              });
              this.meteringFailuresCounter.add(1, { reason: 'dropped_usage_persist_failed', type: 'dropped_usage', org_id: orgId });
            }
          } else {
            this.meterOrgUnresolved('dropped_usage', event.runId, eventType, droppedEvent.droppedUsage.length);
          }
        }

        // On run-finished: flush content-block events to S3 JSONL artifact.
        // The ENTIRE block is non-fatal so the run-finished ACK still happens —
        // orgId resolution, flowId resolution, AND the flush itself all
        // log-and-continue. getOrganizationId/resolveFlowId previously sat OUTSIDE
        // this handling, so a DB error in either threw to processEntry's catch,
        // skipped the ACK, and let the reaper eventually dead-letter a run-finished
        // event — stranding it, with the flush it was trying to protect never
        // performed. Idempotency guard inside flushIfPresent handles replays.
        if (event.type === 'run-finished') {
          try {
            const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
            if (orgId) {
              const flowId = await this.stepTraceFlush.resolveFlowId(orgId, event.runId);
              await this.stepTraceFlush.flushIfPresent(event.runId, orgId, flowId ?? '', id);
            }
          } catch (err) {
            this.logger.warn(`step-trace flush failed for run ${event.runId}: ${(err as Error).message}`);
          }
        }

        await this.ack(id);
        outcome = 'ok';
      } catch (err) {
        outcome = 'failed';
        const e = err as Error;
        this.logger.warn(`upsert failed for entry ${id}: ${e.message}`);
        // Stack is important for diagnosis of intermittent failures. Keep it
        // out of the warn-line headline so log search stays simple, but emit
        // the full stack as a separate debug line.
        this.logger.debug?.(`upsert failure stack for ${id}:\n${e.stack ?? '(no stack)'}`);
        // Leave on pending list; reaper will retry. A DB timeout (BUG-QA-5) lands
        // here like any other failure, which is the point: bounding the waits
        // hands a stalled entry to the retry path instead of blocking the loop.
      }
    } finally {
      this.recordEntryDuration(id, eventType, outcome, Date.now() - startedAtMs);
    }
  }

  /**
   * BUG-QA-5: record one entry's processing time and shout about it when it is
   * slow enough to be holding up the queue.
   *
   * The WARN is the half that pages a human. The consumer is serial, so a single
   * slow entry delays EVERY later event — and before this, an 80s stall produced
   * no log line whatsoever; the only symptom was a run inspector showing stale,
   * misleading state. Anything over the threshold is worth a line with the entry
   * id in it so the specific event can be pulled from the stream.
   *
   * Never throws: instrumentation must not be able to fail an entry that
   * otherwise succeeded, nor mask the original error on the failure path.
   */
  private recordEntryDuration(id: string, eventType: string, outcome: EntryOutcome, durationMs: number): void {
    try {
      KFMetrics.runEventEntryDuration.record(durationMs, { event_type: eventType, outcome });
      if (durationMs >= RUN_EVENT_SLOW_ENTRY_WARN_MS) {
        this.logger.warn(`slow run-event entry ${id} type=${eventType} outcome=${outcome} durationMs=${durationMs} (threshold ${RUN_EVENT_SLOW_ENTRY_WARN_MS}ms) — the consumer is serial, so every later entry waited on this`);
      }
    } catch {
      // Metrics/logging must never break event processing.
    }
  }

  /**
   * Reaper sweep: re-attempt any entry pending > PENDING_IDLE_THRESHOLD_MS, and
   * dead-letter one that has exhausted its retry budget.
   *
   * EVERY entry is CLAIMED before it is touched. `XCLAIM`'s `min-idle-time` is
   * the atomic gate that makes this pod the single owner of the entry for this
   * sweep: the claim resets the entry's idle clock, so a second pod racing for
   * the same id matches nothing and gets back an empty reply. Nothing else here
   * — not the reprocess, not the dead-letter write — happens without a
   * successful claim.
   *
   * The previous implementation claimed nothing. It swept the GROUP-wide pending
   * list, so all N replicas reprocessed every idle entry concurrently (the
   * production trigger for the duplicate vertex rows and double-counted run cost
   * documented in `flowRunVertexResult.service.ts`'s SVC-BUG-032/039 block), and
   * two pods crossing the retry ceiling in the same window BOTH wrote the entry
   * to the DLQ — duplicate dead-letter records that a later replay bills twice.
   *
   * The retry budget is the pending list's OWN delivery counter, reported by
   * XPENDING and incremented by each of our claims. It is group state living in
   * Redis, so it is shared by every replica (the old per-pod hash gave a real
   * budget of `MAX_REAPER_RETRIES × replica count`) and it survives a restart
   * for real (the old hash was keyed on `POD_NAME ?? hostname()`, so with
   * POD_NAME unset — the default — every restart started a fresh key at zero,
   * exactly the opposite of what its docblock claimed). A Redis outage can no
   * longer silently reset the count either: there is no separate read to fail
   * open on, because the counter arrives with the entry.
   *
   * Leftover `kf:reaper-retries:*` hashes from before this change carry a 7-day
   * TTL and expire on their own; nothing reads them.
   */
  async reaperSweep(): Promise<void> {
    const pending = await xpendingIdle(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, PENDING_IDLE_THRESHOLD_MS, '-', '+', REAPER_BATCH_SIZE);
    if (!pending || pending.length === 0) return;

    for (const [id, , , deliveryCount] of pending) {
      if (this.shuttingDown) return;

      const claimed = await xclaim(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, this.consumerName, PENDING_IDLE_THRESHOLD_MS, id);
      if (claimed.length === 0) {
        // Either another pod claimed it between our XPENDING and our XCLAIM, or
        // (Redis >= 7) the stream entry behind it was trimmed away and Redis
        // dropped it from the pending list for us. Both mean "not ours".
        continue;
      }
      const fields = claimed[0][1];
      if (fields === null) {
        // Redis < 7 hands back a null payload for a pending id whose stream
        // entry was trimmed by MAXLEN. Nothing to reprocess — ACK to release it.
        await this.ack(id);
        continue;
      }

      if (deliveryCount > MAX_REAPER_RETRIES) {
        await this.deadLetter(id, fields);
        continue;
      }
      await this.processEntry(id, fields);
    }
  }

  /**
   * Report a metering branch skipped because the run's organizationId could not
   * be resolved.
   *
   * Every billing branch in `processEntry` guards on a resolved orgId, and all
   * of them used to have no else: a run whose snapshot lookup returned null
   * skipped LLM metering, connector metering and dropped-usage persistence
   * alike, and the entry was then ACKed with outcome 'ok'. Nothing separated
   * that from an event that simply carried nothing billable, so a systematic
   * resolution failure — a replica behind on run rows, a snapshot-cache
   * regression — would have read as an unexplained dip in billed volume and
   * nothing else.
   *
   * Deliberately does NOT block the ACK. A deleted run is a legitimate terminal
   * state and redelivery cannot make its org resolvable, so un-ACKing would only
   * feed the entry to the reaper until it dead-lettered. What was missing here
   * is the signal, not a retry.
   */
  private meterOrgUnresolved(kind: 'llm' | 'connector' | 'dropped_usage', runId: string, eventType: string, recordCount: number): void {
    this.logger.warn(`metering skipped — organizationId unresolved for run; ${recordCount} ${kind} record(s) not forwarded`, {
      run_id: runId,
      event_type: eventType,
      metering_kind: kind,
      record_count: recordCount,
    });
    // org_id is empty by construction — an unresolvable org IS the condition
    // being counted, so the attribute set stays uniform with the other call sites.
    this.meteringFailuresCounter.add(1, { reason: 'org_unresolved', type: kind, org_id: '' });
  }

  /**
   * Read at call time (not construction time) so tests can flip the env var
   * between cases without re-instantiating the consumer.
   */
  private isCostTrackingEnabled(): boolean {
    const v = (process.env.COST_TRACKING_ENABLED ?? 'true').toLowerCase();
    return v === 'true' || v === '1';
  }

  /**
   * Resolve a UsageResultInput from an LlmUsageWireDTO:
   * 1. Look up local pricing from PricingCacheService → costMicros.
   * 2. Best-effort POST to token-svc /v1/admin/usage → usageEventId.
   *    On any failure, usageEventId is null (retry cron picks it up, Task 9).
   *
   * `eventTs` is the event's `ts` field (ISO string from the runner), used as
   * the LLM-call timestamp sent to token-svc and persisted as `usageOccurredAt`.
   * Using the original event time (not wall-clock) ensures the retry cron
   * (Task 9) sends the real LLM-call time to token-svc, not the retry wall-clock.
   *
   * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §6.5-6.6
   */
  private async resolveUsage(wire: LlmUsageWireDTO, runId: string, vertexId: string, billingSeq: string, recordIndex: number, orgId: string, flowId: string | null, eventTs: string): Promise<UsageResultInput> {
    const pricing = this.pricingCache.lookup(wire.model);
    if (!pricing) {
      this.logger.warn(`No pricing for model=${wire.model} provider=${wire.provider}; costMicros=0`);
    }
    const costMicros = pricing ? computeCostMicrosLocal(pricing, wire) : 0n;

    // Per-record idempotency key. Record 0 keeps the legacy key so single-record
    // vertices (the common case) dedupe exactly against the cron-retry backstop;
    // records ≥1 (e.g. RAG's chat call after the embed call) append the index.
    // Shared derivation (ROULETTE-2B-FU(a)) — every other path that can submit
    // or trace this record derives its key from the same helper.
    const idempotencyKey = usageIdempotencyKey(runId, vertexId, billingSeq, recordIndex);

    const billing = resolveBillingIdentity(wire);
    if (billing.degraded) {
      this.logger.warn(`usage billing identity degraded to ${billing.providerSource} — wire values were not verifiable`, {
        run_id: runId,
        vertex_id: vertexId,
        org_id: orgId,
        wire_provider_source: wire.providerSource ?? null,
        wire_tier_key: wire.tierKey ?? null,
        wire_tier_version: wire.tierVersion ?? null,
      });
    }

    let usageEventId: string | null = null;
    const usageBody = {
      orgId,
      name: `flow-run:${vertexId}`,
      occurredAt: eventTs,
      llm: wire.provider,
      model: wire.model,
      inputTokens: String(wire.inputTokens),
      outputTokens: String(wire.outputTokens),
      cacheWriteTokens: String(wire.cacheCreationTokens ?? 0),
      cacheReadTokens: String(wire.cacheReadTokens ?? 0),
      // Non-token billable units (STT per audio-second, TTS per character).
      ...(wire.durationSec !== undefined ? { durationSec: String(wire.durationSec) } : {}),
      ...(wire.characterCount !== undefined ? { characterCount: String(wire.characterCount) } : {}),
      // Actual-served billing identity (Task 15, spec §9) — the runner stamps
      // these from the TierLlmClient candidate that actually served the request
      // after failover. A record with no providerSource is a BYO
      // (client-supplied key) call; `resolveBillingIdentity` defaults it
      // explicitly so token-svc always sees a billing source rather than
      // inferring one, and validates the tier pair instead of casting it. See
      // that function for why an unverifiable identity is waived outright.
      providerSource: billing.providerSource,
      ...(billing.tierKey !== null ? { tierKey: billing.tierKey } : {}),
      ...(billing.tierVersion !== null ? { tierVersion: billing.tierVersion } : {}),
      idempotencyKey,
      metadata: { flowRunId: runId, ...(flowId ? { flowId } : {}), vertexId },
    };
    try {
      const resp = await this.tokenSvc.recordUsageAdmin(usageBody);
      usageEventId = resp.id;
      this.meteringEventsCounter.add(1, { status: 'success', type: 'llm', org_id: orgId });
    } catch (err) {
      if (isPermanentTokenSvcError(err)) {
        // Permanent rejection (e.g. uncatalogued model → 400): retrying can never
        // succeed. Persist a durable, replayable reject record instead of burning
        // retries and silently dropping the row at 24h age-out (ROULETTE-2B).
        this.meteringEventsCounter.add(1, { status: 'dropped', type: 'llm', org_id: orgId });
        this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type: 'llm', org_id: orgId });
        await this.droppedUsage
          .insertRejection({ organizationId: orgId, flowRunId: runId, vertexId, idempotencyKey, reason: 'upstream_catalog_miss', submissionBody: usageBody })
          .catch((e) => this.logger.warn(`reject-record persist failed run=${runId} vertex=${vertexId}: ${(e as Error).message}`));
      } else {
        this.logger.warn(`token-svc usage record failed; will retry. err=${(err as Error).message}`);
        this.meteringEventsCounter.add(1, { status: 'failed', type: 'llm', org_id: orgId });
        this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type: 'llm', org_id: orgId });
        await this.enqueueRetry('llm', usageBody, runId, vertexId, eventSeqToken(billingSeq, recordIndex));
      }
    }

    return {
      costMicros,
      usageEventId,
      inputTokens: wire.inputTokens,
      outputTokens: wire.outputTokens,
      cacheCreationTokens: wire.cacheCreationTokens ?? 0,
      cacheReadTokens: wire.cacheReadTokens ?? 0,
      modelSlug: wire.model,
      providerSlug: wire.provider,
      // SEC-B-01: persisted alongside (never replacing) modelSlug/providerSlug
      // — the SAME resolved identity the token-svc billing POST above was built
      // from, so the persisted masking signal can never drift from what was
      // billed. Reading tierKey/tierVersion off the raw wire here (as this used
      // to) would have persisted a served identity token-svc had just refused.
      providerSource: billing.providerSource,
      tierKey: billing.tierKey,
      tierVersion: billing.tierVersion,
      usageOccurredAt: new Date(eventTs),
      // Exactly one record — this IS the per-record resolution. aggregateUsageResults
      // sums these when a vertex emitted several (ROULETTE-2B-FU(e)).
      recordCount: 1,
    };
  }

  private async enqueueRetry(type: 'llm' | 'connector', body: Record<string, unknown>, flowRunId: string, vertexId: string, eventSeq?: string): Promise<void> {
    try {
      await this.usageRetryQueue.add(
        'usage-retry',
        { type, body, orgId: body['orgId'], flowRunId, vertexId, eventSeq },
        {
          delay: 60_000,
          attempts: 5,
          backoff: { type: 'exponential', delay: 60_000 },
          removeOnComplete: 1000,
          removeOnFail: 1000,
        },
      );
    } catch (err) {
      this.logger.warn(`Failed to enqueue usage retry: ${(err as Error).message}`);
    }
  }

  /**
   * Forward each connector API call to token-svc, mirroring the LLM lane's
   * failure handling.
   *
   * A PERMANENT rejection (400/422 — an unknown connectorSlug, a body token-svc
   * will never accept) is parked as a durable, replayable reject record instead
   * of being enqueued. It used to be enqueued like any other failure, which
   * meant a rejection that could not possibly succeed burned all five BullMQ
   * attempts, fired the `retry_exhausted` billing-integrity alarm — an alarm
   * that is supposed to mean "we may have lost billable usage", raised here for
   * a case nobody could act on — and then vanished under `removeOnFail` with no
   * trace of the call anywhere. The LLM lane has done the right thing since
   * ROULETTE-2B; this is the same treatment, on the same storage.
   */
  async resolveConnectorUsage(calls: ConnectorApiCallWireDTO[], orgId: string, flowRunId: string): Promise<void> {
    for (const call of calls) {
      // One body, built once: it is what is submitted, what the retry job
      // carries, and what a parked reject record replays. Rebuilding it per use
      // is how the submitted and replayed bodies drift apart.
      const body = {
        orgId,
        connectorSlug: call.connectorSlug,
        method: call.method,
        endpoint: call.endpoint,
        statusCode: call.statusCode,
        occurredAt: call.occurredAt,
        flowRunId,
        vertexId: call.vertexId,
        idempotencyKey: connectorUsageIdempotencyKey(flowRunId, call.vertexId, call.callSeq),
      };
      try {
        await this.tokenSvc.recordConnectorUsageAdmin(body);
        this.meteringEventsCounter.add(1, { status: 'success', type: 'connector', org_id: orgId });
      } catch (err) {
        if (isPermanentTokenSvcError(err)) {
          this.meteringEventsCounter.add(1, { status: 'dropped', type: 'connector', org_id: orgId });
          this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type: 'connector', org_id: orgId });
          await this.droppedUsage
            .insertRejection({
              organizationId: orgId,
              flowRunId,
              vertexId: call.vertexId,
              idempotencyKey: body.idempotencyKey,
              reason: DROPPED_USAGE_REASON.CONNECTOR_UPSTREAM_REJECT,
              submissionBody: body,
            })
            // Swallowed for the same reason the LLM lane swallows it: the run
            // event must still ACK, and the entry stays re-sweepable if it does not.
            .catch((e) => this.logger.warn(`connector reject-record persist failed run=${flowRunId} vertex=${call.vertexId}: ${(e as Error).message}`));
        } else {
          this.meteringEventsCounter.add(1, { status: 'failed', type: 'connector', org_id: orgId });
          this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type: 'connector', org_id: orgId });
          await this.enqueueRetry('connector', body, flowRunId, call.vertexId);
        }
      }
    }
  }

  private async ack(id: string): Promise<void> {
    try {
      await xack(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, id);
    } catch (err) {
      this.logger.warn(`xack failed for ${id}: ${(err as Error).message}`);
    }
  }

  /**
   * Write one exhausted entry to the DLQ and ACK it away, ATOMICALLY.
   *
   * `fields` comes from the caller's successful XCLAIM rather than a fresh
   * XRANGE: the claim is what proves we are the only pod dead-lettering this
   * entry, so re-reading the payload separately would just add a round trip and
   * a window in which the entry could be trimmed between the two calls.
   *
   * The XADD-to-DLQ and the XACK go in ONE MULTI/EXEC. Done sequentially — XADD,
   * then a best-effort `ack()` that SWALLOWS its own error — a connection dropped
   * AFTER the XADD but BEFORE the XACK left the entry on the PEL while a DLQ record
   * already existed. The next reaper sweep re-claimed it (still over budget) and
   * dead-lettered it AGAIN: a duplicate DLQ record. A manual replay re-injects a
   * DLQ record onto the run-events stream, where it earns a FRESH stream id. The
   * usage of an event without an `id` field is billed by that stream id (see
   * `billingSeqOf`), not by `origStreamId`, so the duplicate bills the usage
   * twice. Wrapping both in MULTI means Redis applies them together or not at all:
   * a partial failure leaves the entry pending for one clean retry instead of
   * minting a duplicate. `origStreamId` is still stamped for traceability.
   */
  private async deadLetter(id: string, fields: string[]): Promise<void> {
    try {
      const results = await this.redis
        .multi()
        .xadd(RUN_EVENTS_DLQ_STREAM_KEY, '*', ...fields, 'origStreamId', id)
        .xack(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, id)
        .exec();
      // exec() resolves null only on a WATCH abort (we never WATCH) and otherwise
      // an array of [err, reply] pairs. Surface any of them so a failed XADD/XACK
      // is retried by the next sweep rather than logged as a false success.
      if (results === null) throw new Error('DLQ MULTI aborted');
      for (const [cmdErr] of results) {
        if (cmdErr) throw cmdErr;
      }
      this.logger.error(`dead-lettered entry ${id} after ${MAX_REAPER_RETRIES} retries`);
    } catch (err) {
      this.logger.error(`dead-letter failed for ${id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Stream entry id is `<ms>-<seq>`. The previous implementation used only the
 * `<ms>` portion, so two entries produced in the same millisecond (`100-0`,
 * `100-1`) collapsed to the SAME eventSeq — destroying the within-ms ordering
 * and letting the GREATEST() / `<=` upsert guard drop the later event.
 *
 * Fold both parts into a single strictly-monotonic bigint: `ms * 1e5 + seq`.
 * Redis ms (~1.7e12) * 1e5 ≈ 1.7e17, comfortably inside int64 (9.2e18), and
 * the per-ms `seq` never approaches 1e5 (that would be 100M entries/sec).
 * Returned as a string for safe pg-bigint round-trip through Postgres.
 */
const EVENT_SEQ_MS_MULTIPLIER = 100000n;

export function parseEventSeqFromStreamId(id: string): string {
  const dash = id.indexOf('-');
  if (dash === -1) return (BigInt(id) * EVENT_SEQ_MS_MULTIPLIER).toString();
  const ms = id.slice(0, dash);
  const seq = id.slice(dash + 1);
  return (BigInt(ms) * EVENT_SEQ_MS_MULTIPLIER + BigInt(seq)).toString();
}

/**
 * The number an event's usage is billed and counted under, made from the `id` the runner
 * gave the event. The stream id cannot be it: the runner writes an event again when the
 * connection is lost before the answer, and the second entry has another (runner-185-01).
 *
 * A bigint, because it takes the place of the stream sequence in `appliedEventSeqs` and
 * in the idempotency key. With bit 62 set it is above every sequence of a stream entry.
 * Null for an entry of a runner that gives no id: that one is billed by its stream id.
 */
function billingSeqOf(fields: string[]): string | null {
  const at = fields.findIndex((f, i) => i % 2 === 0 && f === 'id');
  if (at === -1) return null;
  const hash = createHash('sha256')
    .update(fields[at + 1])
    .digest()
    .readBigUInt64BE();
  return (BigInt.asUintN(62, hash) + 2n ** 62n).toString();
}

/**
 * Collapse the per-record usage results for a single vertex into ONE
 * UsageResultInput for the persisted `flow_run_vertex_results` row (whose usage
 * columns are single-valued). Costs and tokens are summed; the row's
 * usageEventId is the first record that actually minted a token-svc event (null
 * only when EVERY record's POST failed — that's the cron-retry signal).
 *
 * model/provider: a single record → that record's; multiple DISTINCT billable
 * calls (e.g. RAG embed + chat) → null, because there is no single representative
 * model AND because a null model makes the aggregate-reconstruction cron retry
 * skip the row (it can't faithfully re-price summed cross-model tokens). The
 * per-record BullMQ retries — which carry each record's exact body — remain the
 * retry path for multi-record vertices. Records preserve the exact token-svc
 * line items either way.
 */
function aggregateUsageResults(records: UsageResultInput[]): UsageResultInput {
  if (records.length === 1) return records[0];
  const firstMinted = records.find((r) => r.usageEventId !== null);
  return {
    costMicros: records.reduce((s, r) => s + r.costMicros, 0n),
    usageEventId: firstMinted?.usageEventId ?? null,
    inputTokens: records.reduce((s, r) => s + r.inputTokens, 0),
    outputTokens: records.reduce((s, r) => s + r.outputTokens, 0),
    cacheCreationTokens: records.reduce((s, r) => s + r.cacheCreationTokens, 0),
    cacheReadTokens: records.reduce((s, r) => s + r.cacheReadTokens, 0),
    // No single representative model across distinct billable calls → null.
    modelSlug: null,
    providerSlug: null,
    // SEC-B-01: same "no single representative value" reasoning as
    // modelSlug/providerSlug above — null here means toDTO's masking check
    // finds nothing to mask anyway (modelSlug/providerSlug are already
    // null), so this has no observable read-side effect either way.
    providerSource: null,
    // Same "no single representative value across distinct billable calls"
    // reasoning as providerSource above.
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: records[0].usageOccurredAt,
    // ROULETTE-2B-FU(e): the honest count of billable calls behind the summed
    // tokens. This is what makes the row's aggregate-ness an explicit stored
    // fact rather than something the retry cron infers from a null modelSlug.
    recordCount: records.reduce((s, r) => s + r.recordCount, 0),
  };
}

export function classifyMeteringError(err: unknown): string {
  const status = tokenSvcStatus(err);
  if (status !== undefined) {
    if (status >= 500) return 'token_svc_5xx';
    if (status >= 400) return isPermanentTokenSvcError(err) ? 'upstream_rejected' : 'token_svc_4xx_retryable';
  }
  const msg = String((err as Error)?.message ?? err);
  if (msg.includes('timeout') || msg.includes('ETIMEDOUT')) return 'token_svc_timeout';
  if (/\b5[0-9]{2}\b/.test(msg)) return 'token_svc_5xx';
  if (msg.includes('pricing') || msg.includes('No pricing')) return 'pricing_cache_miss';
  return 'unknown';
}
