import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import * as opentelemetry from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import type { LlmUsageWireDTO, RunEvent } from '@kineticflux/shared-dto';
import type { ConnectorApiCallWireDTO } from '@kineticflux/shared-dto/runs/connectorApiCallWire.dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { ProviderSourceENUM } from '@kineticflux/shared-dto/enums/providerSource.enum';
import type { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { computeCostMicrosLocal } from '../../cost/compute-cost-micros.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService, UsageResultInput } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isPermanentTokenSvcError, tokenSvcStatus } from '../../token-svc/tokenSvcErrorClass.js';
import { eventSeqToken, usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { STREAM_REDIS_CLIENT } from './runEvents.service.js';
import { StepTraceFlushService } from './stepTraceFlush.service.js';
import { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY, isRunEventsConsumerEnabled } from '../runEvents.constants.js';
import { xreadgroup, xpendingIdle, xrange, xack } from './redisStreamHelpers.js';

// Re-exported from the leaf constants module (see runEvents.constants.ts for
// why) so existing importers of these names from this file keep working.
export { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY } from '../runEvents.constants.js';

const READ_BLOCK_MS = 5_000;
const READ_BATCH_SIZE = 100;
const REAPER_INTERVAL_MS = 60_000;
const PENDING_IDLE_THRESHOLD_MS = 5 * 60 * 1_000; // 5 minutes
const MAX_REAPER_RETRIES = 3;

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

/**
 * `XREADGROUP`-driven persistence consumer. Reads the shared
 * `kf:run-events` stream, derives upsert inputs from each event, and
 * commits via `FlowRunVertexResultService.upsertFromEvent`. ACK only after
 * successful upsert; failures stay on the pending list and are retried by
 * the reaper.
 *
 * Multi-replica safe: each pod gets a unique consumer name, Redis
 * round-robins entries. The eventSeq guard in the upsert handles cross-pod
 * out-of-order delivery for the same (flowRunId, vertexId).
 */
@Injectable()
export class RunEventsConsumerService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RunEventsConsumerService.name);
  private readonly consumerName: string;
  private running = false;
  private readLoop: Promise<void> | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  /**
   * Per-entry retry counter for the reaper sweep.
   * Persisted in a Redis hash (key: `kf:reaper-retries:<consumer>`) so retries
   * survive a pod restart. An in-memory fallback is used only for the current
   * request cycle before Redis can be read.
   */
  private reaperRetriesKey!: string;
  private readonly meteringEventsCounter: Counter;
  private readonly meteringFailuresCounter: Counter;

  constructor(
    @Inject(STREAM_REDIS_CLIENT) private readonly redis: Redis,
    private readonly results: FlowRunVertexResultService,
    private readonly pricingCache: PricingCacheService,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly stepTraceFlush: StepTraceFlushService,
    private readonly droppedUsage: DroppedLlmUsageService,
    @InjectQueue('usage-retry') private readonly usageRetryQueue: Queue,
  ) {
    this.consumerName = process.env.POD_NAME ?? hostname();
    this.reaperRetriesKey = `kf:reaper-retries:${this.consumerName}`;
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
    await this.ensureGroupExists();
    this.running = true;
    this.readLoop = this.runReadLoop().catch((err) => {
      this.logger.error(`read loop crashed: ${(err as Error).message}`);
    });
    this.reaperTimer = setInterval(() => {
      void this.reaperSweep().catch((err) => this.logger.warn(`reaper sweep failed: ${(err as Error).message}`));
    }, REAPER_INTERVAL_MS);
    // Don't keep the event loop alive for the cron — process should exit
    // cleanly on SIGTERM regardless of timer state.
    this.reaperTimer.unref?.();
    this.logger.log(`runEventsConsumer started — consumer=${this.consumerName}`);
  }

  async onApplicationShutdown(): Promise<void> {
    this.running = false;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    if (this.readLoop) {
      await this.readLoop.catch(() => {});
      this.readLoop = null;
    }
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
      // ACK immediately so they don't build up on the pending list.
      if (event.category === 'content') {
        await this.ack(id);
        return;
      }

      try {
        const eventSeq = parseEventSeqFromStreamId(id);
        // Branch on whether the event carries LLM usage data. Supported on
        // vertex-built, vertex-failed, and vertex-failed-handled (spec §6.4 +
        // 42-F1). `usage` is a LIST — one record per distinct billable
        // provider/model call on the vertex (e.g. RAG: an embedding model then a
        // chat model). Each record bills as its own token-svc line item; the
        // persisted per-vertex row stores the aggregate. The handled-error path
        // (vertex-failed-handled) is metered identically so tokens spent by a
        // vertex whose error was caught by an error-edge are not billed to nobody.
        const usageEvent = event as RunEvent & { usage?: LlmUsageWireDTO[]; vertexId?: string };
        const usageRecords = usageEvent.usage;
        const hasUsage = (event.type === 'vertex-built' || event.type === 'vertex-failed' || event.type === 'vertex-failed-handled') && Array.isArray(usageRecords) && usageRecords.length > 0 && this.isCostTrackingEnabled();

        let usageResult: UsageResultInput | undefined;
        if (hasUsage && usageRecords && usageEvent.vertexId) {
          // Resolve orgId from the snapshot cache (same lookup upsertFromEvent
          // will do internally). Pre-resolving here lets us pass it to token-svc.
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            const perRecord: UsageResultInput[] = [];
            for (let i = 0; i < usageRecords.length; i++) {
              perRecord.push(await this.resolveUsage(usageRecords[i], event.runId, usageEvent.vertexId, eventSeq, i, orgId, event.ts));
            }
            usageResult = aggregateUsageResults(perRecord);
          }
        }

        await this.results.upsertFromEvent(event, eventSeq, usageResult);

        // Forward connector API call records to token-svc for usage tracking.
        const connectorEvent = event as RunEvent & { connectorApiCalls?: ConnectorApiCallWireDTO[] };
        if (connectorEvent.connectorApiCalls && connectorEvent.connectorApiCalls.length > 0) {
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            await this.resolveConnectorUsage(connectorEvent.connectorApiCalls, orgId, event.runId);
          }
        }

        // Persist any billable LLM calls the runner couldn't emit for want of
        // provider/model (spec 2026-07-10-metering-silent-drop-observability).
        // Same terminal-event set as the usage branch above. Deliberately NOT
        // gated on isCostTrackingEnabled() (unlike the usage branch above) —
        // dropped-usage persistence is diagnostic observability, independent of
        // whether billing forwarding is on. Do not add the gate here.
        const droppedEvent = event as RunEvent & { droppedUsage?: DroppedLlmUsageWireDTO[] };
        if ((event.type === 'vertex-built' || event.type === 'vertex-failed' || event.type === 'vertex-failed-handled') && droppedEvent.droppedUsage && droppedEvent.droppedUsage.length > 0) {
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            try {
              await this.droppedUsage.insertMany(orgId, event.runId, droppedEvent.droppedUsage);
            } catch (err) {
              // Never block the run-event ACK on a drop-persist failure; the record
              // will re-arrive on redelivery and dedupe on the unique constraint.
              this.logger.warn(`dropped-usage persist failed run=${event.runId}: ${(err as Error).message}`);
            }
          }
        }

        // On run-finished: flush content-block events to S3 JSONL artifact.
        // Flush failure is non-fatal — log and continue so the run-finished ACK
        // still happens. Idempotency guard inside flushIfPresent handles replays.
        if (event.type === 'run-finished') {
          const orgId = await this.results.getSnapshotCache().getOrganizationId(event.runId);
          if (orgId) {
            const flowId = await this.stepTraceFlush.resolveFlowId(orgId, event.runId);
            await this.stepTraceFlush.flushIfPresent(event.runId, orgId, flowId ?? '').catch((err) => {
              this.logger.warn(`step-trace flush failed for run ${event.runId}: ${(err as Error).message}`);
            });
          }
        }

        await this.ack(id);
        outcome = 'ok';
        // Clear persisted retry count on success so a future idle entry for
        // the same id starts from zero.
        await this.redis.hdel(this.reaperRetriesKey, id).catch(() => undefined);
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
   * Reaper sweep: re-attempt any entry pending > PENDING_IDLE_THRESHOLD_MS.
   * After MAX_REAPER_RETRIES failures, dead-letter to a separate stream and
   * ACK to release the pending entry.
   *
   * Retry counts are persisted in a Redis hash (`kf:reaper-retries:<consumer>`)
   * so a pod restart does not reset the counter and entries eventually
   * dead-letter even under a crash-loop scenario.
   */
  async reaperSweep(): Promise<void> {
    const pending = await xpendingIdle(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, PENDING_IDLE_THRESHOLD_MS, '-', '+', 100);
    if (!pending || pending.length === 0) return;

    for (const entry of pending) {
      const id = entry[0];

      // Load persisted retry count from Redis, increment, and persist back.
      const rawCount = await this.redis.hget(this.reaperRetriesKey, id).catch(() => null);
      const retries = (rawCount !== null ? parseInt(rawCount, 10) : 0) + 1;

      if (retries > MAX_REAPER_RETRIES) {
        await this.deadLetter(id);
        // Remove the persisted count for the dead-lettered entry.
        await this.redis.hdel(this.reaperRetriesKey, id).catch(() => undefined);
        continue;
      }
      await this.redis.hset(this.reaperRetriesKey, id, String(retries)).catch(() => undefined);
      // Rolling 7-day TTL so the hash is auto-reaped after a pod rename or
      // consumer churn — prevents orphaned hashes from accumulating indefinitely.
      await this.redis.expire(this.reaperRetriesKey, 7 * 24 * 3600).catch(() => undefined);

      // Re-read the entry payload (XPENDING doesn't return fields).
      const got = await xrange(this.redis, RUN_EVENTS_STREAM_KEY, id, id);
      if (!got || got.length === 0) {
        // Entry is gone (pruned by MAXLEN). ACK to release pending.
        await this.ack(id);
        await this.redis.hdel(this.reaperRetriesKey, id).catch(() => undefined);
        continue;
      }
      await this.processEntry(id, got[0][1]);
    }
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
  private async resolveUsage(wire: LlmUsageWireDTO, runId: string, vertexId: string, eventSeq: string, recordIndex: number, orgId: string, eventTs: string): Promise<UsageResultInput> {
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
    const idempotencyKey = usageIdempotencyKey(runId, vertexId, eventSeq, recordIndex);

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
      // these from the TierLlmClient candidate that actually served the
      // request after failover. A record with no providerSource is a BYO
      // (client-supplied key) call; default it explicitly so token-svc always
      // sees an explicit billing source rather than inferring one.
      //
      // SVC-DIAG-16 follow-up: an explicit ALLOWLIST, not a pass-through cast.
      // The runner may only ever stamp KF_TIER (TierLlmClient, the field's only
      // producer) or omit the field. PLATFORM is svc-originated (auto-diagnosis
      // POSTs token-svc directly) and CONSUMES credits at actual cost, so
      // honoring it off the wire would let a runner bug bill an org for its own
      // BYO spend. The previous `as ProviderSourceENUM` was a compile-time
      // fiction — LlmUsageWireDTO is a plain interface carried as JSON on a
      // Redis stream, so nothing validated it at runtime. Anything
      // unrecognized degrades to the waived default rather than being
      // forwarded: for a value svc cannot independently verify, failing toward
      // "we don't charge" is the only safe direction.
      providerSource: wire.providerSource === ProviderSourceENUM.KF_TIER ? ProviderSourceENUM.KF_TIER : ProviderSourceENUM.BYO,
      ...(wire.tierKey !== undefined ? { tierKey: wire.tierKey as TierKeyENUM } : {}),
      ...(wire.tierVersion !== undefined ? { tierVersion: wire.tierVersion } : {}),
      idempotencyKey,
      metadata: { flowRunId: runId, vertexId },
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
        await this.enqueueRetry('llm', usageBody, runId, vertexId, eventSeqToken(eventSeq, recordIndex));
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
      // — same value already computed for the token-svc billing POST above,
      // so the persisted masking signal can never drift from what was billed.
      providerSource: usageBody.providerSource,
      tierKey: wire.tierKey ?? null,
      tierVersion: wire.tierVersion ?? null,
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

  async resolveConnectorUsage(calls: ConnectorApiCallWireDTO[], orgId: string, flowRunId: string): Promise<void> {
    for (const call of calls) {
      try {
        await this.tokenSvc.recordConnectorUsageAdmin({
          orgId,
          connectorSlug: call.connectorSlug,
          method: call.method,
          endpoint: call.endpoint,
          statusCode: call.statusCode,
          occurredAt: call.occurredAt,
          flowRunId,
          vertexId: call.vertexId,
          idempotencyKey: `${flowRunId}:${call.vertexId}:${call.callSeq}`,
        });
        this.meteringEventsCounter.add(1, { status: 'success', type: 'connector', org_id: orgId });
      } catch (err) {
        this.meteringEventsCounter.add(1, { status: 'failed', type: 'connector', org_id: orgId });
        this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type: 'connector', org_id: orgId });
        await this.enqueueRetry(
          'connector',
          {
            orgId,
            connectorSlug: call.connectorSlug,
            method: call.method,
            endpoint: call.endpoint,
            statusCode: call.statusCode,
            occurredAt: call.occurredAt,
            flowRunId,
            vertexId: call.vertexId,
            idempotencyKey: `${flowRunId}:${call.vertexId}:${call.callSeq}`,
          },
          flowRunId,
          call.vertexId,
        );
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

  private async deadLetter(id: string): Promise<void> {
    try {
      const got = await xrange(this.redis, RUN_EVENTS_STREAM_KEY, id, id);
      if (got && got.length > 0) {
        const fields = got[0][1];
        await this.redis.xadd(RUN_EVENTS_DLQ_STREAM_KEY, '*', ...fields, 'origStreamId', id);
      }
      await this.ack(id);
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
