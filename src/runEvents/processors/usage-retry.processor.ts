import { HttpException, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import * as opentelemetry from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { ConnectorCallRecord } from '../../token-svc/usage/connectorCall.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { classifyMeteringError, isPermanentTokenSvcError, tokenSvcStatus } from '../../token-svc/tokenSvcErrorClass.js';
import { bareEventSeq, isPlainEventSeqToken, usageIdempotencyKeyFromToken } from '../../token-svc/usageIdempotencyKey.js';
import { DROPPED_USAGE_REASON, DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import { BULL_WORKER_OPTIONS } from '../../shared/bullWorkerOptions.js';
import { workerCloseable } from '../../shared/bullmqShutdownGuard.js';
import { TOO_MANY_REQUESTS } from '../../shared/http/upstreamRetry.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';

interface UsageJobTarget {
  orgId: string;
  flowRunId: string;
  vertexId: string;
}
interface LlmUsageJobData extends UsageJobTarget {
  type: 'llm';
  body: UsageRecord;
  // eventSeq is a Postgres bigint (the folded `ms * 1e5 + seq` stream id, ~1.7e17),
  // carried as a string end-to-end. It exceeds Number.MAX_SAFE_INTEGER, so a
  // Number() round-trip would lose precision and the backfill UPDATE's
  // `:eventSeq::bigint = ANY("appliedEventSeqs")` would match zero rows (P0.3).
  eventSeq?: string;
}
interface ConnectorUsageJobData extends UsageJobTarget {
  type: 'connector';
  body: ConnectorCallRecord;
}
export type UsageRetryJobData = LlmUsageJobData | ConnectorUsageJobData;

/** How many submissions one replica has open: with one, a token-svc that hangs lets six through in a minute. */
const USAGE_CONCURRENCY = 10;

/** Those that token-svc turns away together come back spread over this time, or most of them would only be turned away again. */
const RATE_LIMIT_SPREAD_MS = 30_000;
/** A job that still meets the limit after this long uses up attempts, so that it ends. */
const RATE_LIMIT_PATIENCE_MS = 24 * 60 * 60_000;

/**
 * BullMQ processor for the `usage-retry` queue.
 *
 * Submits the usage of finished vertices to token-svc, the first time as well as again
 * after a failure (`RunEventsConsumerService` only queues it). When token-svc has taken
 * LLM usage, writes `usageEventId` onto the FlowRunVertexResult row.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-24-metering-and-usage-alerts-design.md §4.5.4
 */
@Processor('usage-retry', { ...BULL_WORKER_OPTIONS, concurrency: USAGE_CONCURRENCY })
@Injectable()
export class UsageRetryProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageRetryProcessor.name);
  private readonly meteringEventsCounter: Counter;
  private readonly meteringFailuresCounter: Counter;

  constructor(
    private readonly tokenSvc: TokenSvcClientService,
    private readonly vertexResultSvc: FlowRunVertexResultService,
    private readonly droppedUsage: DroppedLlmUsageService,
    private readonly shutdownCoordinator: ShutdownCoordinator,
    private readonly meters: UsageMetersService,
  ) {
    super();
    const meter = opentelemetry.metrics.getMeter('kineticflux-svc');
    this.meteringEventsCounter = meter.createCounter('kf_metering_events_total', { description: 'Total metering events processed' });
    this.meteringFailuresCounter = meter.createCounter('kf_metering_failures_total', { description: 'Total metering event failures' });
  }

  // SHUTDOWN-DRAIN-HANG: see bullmqShutdownGuard.ts. Not onModuleInit —
  // `this.worker` does not exist until @nestjs/bullmq's own onModuleInit has run.
  onApplicationBootstrap(): void {
    this.shutdownCoordinator.register(workerCloseable(this.worker, 'usage-retry'));
  }

  async process(job: Job<UsageRetryJobData>, token?: string): Promise<void> {
    const { data } = job;
    const { type, orgId, flowRunId, vertexId } = data;

    if (data.type === 'llm') {
      const { body, eventSeq } = data;
      let resp: Awaited<ReturnType<typeof this.tokenSvc.recordUsageAdmin>>;
      try {
        resp = await this.tokenSvc.recordUsageAdmin(body);
      } catch (err) {
        if (isPermanentTokenSvcError(err)) {
          // Permanent rejection during retry: stop burning attempts, persist a
          // durable reject record, and COMPLETE the job (ROULETTE-2B b/d). The
          // idempotencyKey on the body is the reject dedup key. insertRejection
          // is NOT caught here — if persisting the reject record itself fails,
          // the job must fail (rethrow) so BullMQ's attempt machinery keeps the
          // record alive for a later retry.
          this.meteringEventsCounter.add(1, { status: 'dropped', type: 'llm', org_id: orgId });
          this.meteringFailuresCounter.add(1, { reason: 'upstream_rejected', type: 'llm', org_id: orgId });
          await this.droppedUsage.insertRejection({
            organizationId: orgId,
            flowRunId,
            vertexId,
            idempotencyKey: this.resolveRejectIdempotencyKey(body, flowRunId, vertexId, eventSeq),
            reason: 'upstream_catalog_miss',
            submissionBody: body,
          });
          // Park the seq so the cron/belt drain filter drops it and it is never
          // re-POSTed (ROULETTE-2B 8b). eventSeq may be absent for legacy jobs —
          // parkEventSeq needs the raw applied-seq bigint, so skip when unknown
          // (the cron will park it on its next sweep). It may also carry the
          // multi-record compound form `${seq}:${recordIndex}` (runEventsConsumer
          // resolveUsage, recordIndex > 0).
          //
          // Unlike the usageEventId backfill below, parking deliberately does NOT
          // fold the compound token down to its bare seq (SVC-BUG-084): the seq is
          // shared by every record of the event, so parking it would declare the
          // WHOLE event resolved while a sibling record may still be pending —
          // draining the row and losing that record's retry. Multi-record parking
          // rides the cron/belt drain path instead, which reasons over the row's
          // recordCount vs cardinality(appliedEventSeqs).
          if (eventSeq !== undefined && isPlainEventSeqToken(eventSeq)) {
            await this.vertexResultSvc.parkEventSeq(orgId, flowRunId, vertexId, eventSeq);
          }
          return;
        }
        await this.waitIfRateLimited(job, token, err);
        await this.keepIfLastAttempt(job, err, () => this.resolveRejectIdempotencyKey(body, flowRunId, vertexId, eventSeq));
        this.countFailedAttempt(type, orgId, err);
        throw err; // transient → let BullMQ retry
      }
      this.meteringEventsCounter.add(1, { status: 'success', type, org_id: orgId });
      if (resp.id && eventSeq !== undefined) {
        // SVC-BUG-084: `eventSeq` here is a TOKEN, not necessarily a bigint — a
        // record ≥1 of a multi-record event carries `<seq>:<recordIndex>`. The
        // backfill matches against `appliedEventSeqs` (bigint[]), which stores one
        // entry per run EVENT, so it needs the bare seq. Passing the compound form
        // straight through made Postgres reject the `::bigint` cast (22P02), the
        // throw escaped process(), and BullMQ burned all 5 attempts before firing
        // `kf_metering_failures_total{reason:'retry_exhausted'}` — a false
        // billing-integrity alarm on a retry whose POST had in fact just succeeded.
        //
        // Pass orgId so the backfill UPDATE is org-scoped at the DB layer (the
        // raw QueryBuilder bypasses the dev-only org-filter guard). The seq is a
        // bigint-as-string — threaded through verbatim, never via Number() (P0.3).
        const appliedSeq = bareEventSeq(eventSeq);
        if (appliedSeq === null) {
          this.logger.warn(`usage-retry LLM job eventSeq is not a bigint token; skipping usageEventId backfill`, { flowRunId, vertexId, orgId });
        } else {
          await this.vertexResultSvc.setUsageEventId(orgId, flowRunId, vertexId, appliedSeq, resp.id);
        }
      } else if (eventSeq === undefined) {
        // The token-svc re-POST succeeded but we cannot backfill usageEventId onto
        // the vertex-result row without the eventSeq. Surface the otherwise-silent
        // skip so it's observable (fields only — no body/secret in the message).
        this.logger.warn(`usage-retry LLM job missing eventSeq; skipping usageEventId backfill`, { flowRunId, vertexId, orgId });
      }
      this.logger.log(`usage-retry LLM success`, { flowRunId, vertexId, usageEventId: resp.id });
    } else if (data.type === 'connector') {
      const { body } = data;
      try {
        await this.meters.recordConnectorCall(body);
      } catch (err) {
        if (isPermanentTokenSvcError(err)) {
          // Same reasoning as the LLM arm above. Without this the job would keep retrying a body token-svc will
          // never accept, exhaust its attempts, raise the retry_exhausted
          // billing-integrity alarm and disappear under removeOnFail.
          //
          // insertRejection is deliberately NOT caught: if persisting the trace
          // fails, the job must fail so BullMQ keeps it alive for another try.
          // There is no eventSeq to park on the connector lane — connector calls
          // are not applied to a vertex row's appliedEventSeqs — so parking is
          // the reject record alone.
          this.meteringEventsCounter.add(1, { status: 'dropped', type: 'connector', org_id: orgId });
          this.meteringFailuresCounter.add(1, { reason: 'upstream_rejected', type: 'connector', org_id: orgId });
          await this.droppedUsage.insertRejection({
            organizationId: orgId,
            flowRunId,
            vertexId,
            idempotencyKey: this.requireConnectorIdempotencyKey(body, flowRunId, vertexId),
            reason: DROPPED_USAGE_REASON.CONNECTOR_UPSTREAM_REJECT,
            submissionBody: body,
          });
          return;
        }
        await this.waitIfRateLimited(job, token, err);
        await this.keepIfLastAttempt(job, err, () => this.requireConnectorIdempotencyKey(body, flowRunId, vertexId));
        this.countFailedAttempt(type, orgId, err);
        throw err; // transient → let BullMQ retry
      }
      this.meteringEventsCounter.add(1, { status: 'success', type, org_id: orgId });
      this.logger.log(`usage-retry connector success`, { flowRunId, vertexId });
    } else {
      this.logger.warn(`usage-retry unknown type: ${String(type)}; dropping job`);
    }
  }

  private countFailedAttempt(type: UsageRetryJobData['type'], orgId: string, err: unknown): void {
    this.meteringEventsCounter.add(1, { status: 'failed', type, org_id: orgId });
    this.meteringFailuresCounter.add(1, { reason: classifyMeteringError(err), type, org_id: orgId });
  }

  /**
   * token-svc is there and only asks to slow down: put the job back until it takes it, and
   * count no attempt. A step with many connector calls lost most of them. (svc-950-04)
   */
  private async waitIfRateLimited(job: Job<UsageRetryJobData>, token: string | undefined, err: unknown): Promise<void> {
    if (tokenSvcStatus(err) !== TOO_MANY_REQUESTS || Date.now() - job.timestamp > RATE_LIMIT_PATIENCE_MS) return;
    const told = err instanceof HttpException ? (err.getResponse() as { retryAfterSeconds?: number }).retryAfterSeconds : undefined;
    await job.moveToDelayed(Date.now() + (told ?? 1) * 1_000 + Math.random() * RATE_LIMIT_SPREAD_MS, token);
    this.meteringEventsCounter.add(1, { status: 'rate_limited', type: job.data.type, org_id: job.data.orgId });
    throw new DelayedError();
  }

  /**
   * On the last attempt, keeps the body as a record that can be replayed: the sweep over the
   * vertex rows finds no connector calls, no speech usage, and nothing of a row that a
   * sibling record has already marked as billed. Here and not in `onFailed`, which nobody
   * waits for. The event is not parked: token-svc has not refused it. (svc-090-01, svc-092-03)
   */
  private async keepIfLastAttempt(job: Job<UsageRetryJobData>, cause: unknown, idempotencyKey: () => string): Promise<void> {
    if (job.attemptsMade + 1 < (job.opts.attempts ?? 1)) return;
    const { type, body, orgId, flowRunId, vertexId } = job.data;
    try {
      await this.droppedUsage.insertRejection({ organizationId: orgId, flowRunId, vertexId, idempotencyKey: idempotencyKey(), reason: DROPPED_USAGE_REASON.RETRY_EXHAUSTED, submissionBody: body });
    } catch (err) {
      this.meteringFailuresCounter.add(1, { reason: 'reject_persist_failed', type, org_id: orgId });
      this.logger.error(`usage-retry: the record of a given-up submission could not be written: ${(err as Error).message}`, { flowRunId, vertexId, cause: (cause as Error).message });
    }
  }

  /**
   * The reject-record dedup key. Prefers the idempotencyKey already carried on
   * the job body (the normal case — every usage body built at ingress carries
   * one). The fallback goes through the shared derivation, whose token form
   * reproduces the ingress key for BOTH shapes the job's `eventSeq` can take:
   * a bare bigint (record 0) and the compound `<seq>:<recordIndex>` (records
   * ≥1). If eventSeq is also absent there is no way to derive a correct key:
   * throw rather than silently persist a malformed one (a failed job is
   * recoverable via BullMQ retry; a bad dedup key is not).
   */
  private resolveRejectIdempotencyKey(body: UsageRecord, flowRunId: string, vertexId: string, eventSeq?: string): string {
    const carried: unknown = body.idempotencyKey;
    if (typeof carried === 'string' && carried.length > 0) return carried;
    if (eventSeq === undefined) {
      throw new Error(`usage-retry: cannot derive a reject idempotencyKey — job body has no idempotencyKey and no eventSeq (flowRunId=${flowRunId}, vertexId=${vertexId})`);
    }
    return usageIdempotencyKeyFromToken(flowRunId, vertexId, eventSeq);
  }

  /**
   * The connector lane's reject dedup key.
   *
   * No derivation fallback exists here, unlike the LLM lane: the connector key
   * is `<flowRunId>:<vertexId>:<callSeq>`, and `callSeq` is not carried on the
   * job outside the body. Every connector job built by
   * `RunEventsConsumerService` carries an idempotencyKey, so an
   * absent one means a malformed job — throw and let BullMQ hold it rather than
   * persist a trace under a key token-svc's dedup will never match, which is
   * how the same call gets billed twice on replay.
   */
  private requireConnectorIdempotencyKey(body: ConnectorCallRecord, flowRunId: string, vertexId: string): string {
    const carried: unknown = body.idempotencyKey;
    if (typeof carried === 'string' && carried.length > 0) return carried;
    throw new Error(`usage-retry: connector job body has no idempotencyKey; cannot persist a reject trace (flowRunId=${flowRunId}, vertexId=${vertexId})`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<UsageRetryJobData> | undefined, err: Error): void {
    const data = job?.data;
    if (job && job.attemptsMade >= (job.opts?.attempts ?? 5)) {
      this.meteringFailuresCounter.add(1, { reason: 'retry_exhausted', type: data?.type ?? 'unknown', org_id: data?.orgId ?? '' });
      this.logger.error(`usage-retry job exhausted after ${job.attemptsMade} attempts`, { flowRunId: data?.flowRunId, vertexId: data?.vertexId, error: err.message });
    }
  }
}
