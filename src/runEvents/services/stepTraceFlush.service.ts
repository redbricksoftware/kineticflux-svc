import { Injectable, Inject, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS, stepTraceKey } from '../../artifacts/artifact.constants.js';
import { vertexPayloadRetentionDays } from '../../flowRunVertexResults/services/vertexPayloadPurge.schedule.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { S3ArtifactStore } from '../../artifacts/services/s3-artifact-store.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { REAPER_IDLE_THRESHOLD_MS, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_STREAM_KEY } from '../runEvents.constants.js';
import { type StreamEntry, xdel, xpending } from './redisStreamHelpers.js';
import { runEventForViewers } from './runEventForViewers.js';

/** How many entries are asked for in one round trip. */
const FETCH_CHUNK = 1000;

/** Longer than an entry stays in the stream of a run that still goes on. */
const CONTENT_INDEX_TTL_S = 7 * 24 * 60 * 60;

/** The ids of the content entries of a run. */
function contentIndexKey(runId: string): string {
  return `${RUN_EVENTS_STREAM_KEY}:content:${runId}`;
}

/** Stream ids are `<ms>-<n>` and must be compared by number. */
function byStreamId(a: string, b: string): number {
  const [aMs, aN] = a.split('-').map(Number);
  const [bMs, bN] = b.split('-').map(Number);
  return aMs - bMs || aN - bN;
}

/**
 * Flushes content-block events for a completed run into a JSONL artifact.
 *
 * Algorithm (spec §7.2):
 *   1. Idempotency check — if a step-trace row already exists, return early.
 *   2. Read the content entries of the run, by the ids that `noteContent` kept.
 *   3. If zero content entries, return early (common path for non-AI flows).
 *   4. Serialize as JSONL (insertion order = ts order), without the credentials in it.
 *   5. S3 PutObject via S3ArtifactStore.
 *   6. INSERT run_artifacts row (vertexId='run' sentinel, metadataJson.kind='step-trace').
 *   7. XDEL the content event ids from the stream (per-id, NOT MINID — terminal
 *      events for the same run interleave and must be preserved per spec §7.4).
 *   8. Emit 'step_trace.flushed' via KFEventEmitterV2.
 *
 * Edge cases:
 *   - Stream trimmed before flush: treated as no-op (no S3 upload, no row).
 *   - Zero content events: no-op (common for non-AI flows).
 *   - Retry replay: idempotency check prevents duplicate run_artifacts rows.
 */
@Injectable()
export class StepTraceFlushService {
  private readonly logger = new Logger(StepTraceFlushService.name);

  constructor(
    // The connection of the consumer that calls this between two of its reads.
    @Inject(RUN_EVENTS_CONSUMER_REDIS_CLIENT) private readonly redis: Redis,
    private readonly artifactStore: S3ArtifactStore,
    private readonly runArtifactService: RunArtifactService,
    private readonly kfEvents: KFEventEmitterV2,
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
    private readonly settings: PlatformSettingsService,
  ) {}

  /**
   * Keeps the id of a content entry, so that the end of the run reads those entries and not
   * the stream of all runs. Must be done before the entry is acknowledged. (svc-092-05)
   */
  async noteContent(runId: string, entryId: string): Promise<void> {
    const key = contentIndexKey(runId);
    const replies = await this.redis.multi().sadd(key, entryId).expire(key, CONTENT_INDEX_TTL_S).exec();
    const failed = replies?.find(([err]) => err)?.[0];
    if (!replies || failed) throw failed ?? new Error('the transaction was discarded');
  }

  /** `finishedId` is the stream id of the event that ended the run. */
  async flushIfPresent(runId: string, organizationId: string, flowId: string, finishedId: string): Promise<void> {
    // Step 1: Idempotency guard — MUST run first, before any other side effects.
    // Terminal-handler replays (StartupReconciler pattern) must not duplicate rows.
    const exists = await this.runArtifactService.existsStepTrace(organizationId, runId);
    if (exists) {
      this.logger.log(`step-trace already flushed for run runId=${runId} org=${organizationId}; skipping`);
      return;
    }

    // Step 2
    const contentEntries = await this.readContent(runId, finishedId);

    // Step 3: No-op if no content events (common path for non-AI flows).
    if (contentEntries.length === 0) return;

    // Trying again does not help, so this is no failure.
    if (!this.artifactStore.isConfigured()) {
      this.logger.warn(`step trace of run ${runId} is not kept: KF_S3_BUCKET is not set`);
      return;
    }

    // Step 4: Serialize as JSONL, in the order of the stream = ts order.
    const jsonl = contentEntries
      .map(({ ev }) => {
        // What the live view hides is not stored either. (svc-1011-01)
        const line = runEventForViewers(
          JSON.stringify({
            vertexId: ev.vertexId,
            ts: ev.ts,
            block: ev.block,
            ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
            ...(ev.agentDepth !== undefined ? { agentDepth: ev.agentDepth } : {}),
          }),
        );
        return line.length > STEP_TRACE_MAX_LINE_CHARS ? omittedTraceLine('too long', ev) : line;
      })
      .join('\n');
    const body = Buffer.from(jsonl, 'utf8');
    const checksum = createHash('sha256').update(body).digest('hex');

    // Before the upload, so that a failure leaves no object without a row.
    const expiresAt = new Date(Date.now() + (await vertexPayloadRetentionDays(this.settings)) * 24 * 60 * 60 * 1000);

    // Step 5: S3 PutObject via S3ArtifactStore.
    const destination = await this.artifactStore.upload({
      organizationId,
      flowRunId: runId,
      key: stepTraceKey(organizationId, runId),
      body,
      mimeType: 'application/x-ndjson',
      // Else the reaper takes the entry for abandoned, and stores the trace a second time.
      withinMs: REAPER_IDLE_THRESHOLD_MS / 2,
    });

    // Step 6: INSERT run_artifacts row.
    // vertexId='run' is the sentinel for run-scoped artifacts (spec §7.3).
    await this.runArtifactService.createInternal({
      organizationId,
      flowRunId: runId,
      vertexId: 'run',
      destinationKind: DestinationKindENUM.S3,
      destination,
      filename: 'steps.jsonl',
      mimeType: 'application/x-ndjson',
      sizeBytes: body.byteLength,
      checksum,
      metadataJson: { kind: 'step-trace', schemaVersion: 1 },
      expiresAt,
    });

    // Step 7: XDEL the content event ids from the stream.
    // Per-id deletion (NOT MINID) so terminal events interleaved in the stream
    // are preserved per spec §7.4.
    const ids = contentEntries.map((c) => c.id);
    await xdel(this.redis, RUN_EVENTS_STREAM_KEY, ...ids);
    await this.redis.del(contentIndexKey(runId));

    // Step 8: Emit for the mutation audit consumer.
    this.kfEvents.emit('step_trace.flushed', {
      runId,
      organizationId,
      flowId,
      blockCount: contentEntries.length,
      sizeBytes: body.byteLength,
    });
  }

  private async readContent(runId: string, finishedId: string): Promise<Array<{ id: string; ev: Record<string, unknown> }>> {
    // Another replica may still be at work on an entry of this run. The group delivers in
    // order, so it is then pending; and what is no longer pending is in the index. So the
    // pending ones first, then the index.
    const ids = new Set<string>();
    let start = '-';
    for (;;) {
      const pending = await xpending(this.redis, RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, start, finishedId, FETCH_CHUNK);
      for (const [id] of pending) ids.add(id);
      if (pending.length < FETCH_CHUNK) break;
      start = `(${pending[pending.length - 1][0]}`;
    }
    for (const id of await this.redis.smembers(contentIndexKey(runId))) ids.add(id);

    const sorted = [...ids].sort(byStreamId);
    const content: Array<{ id: string; ev: Record<string, unknown> }> = [];
    for (let i = 0; i < sorted.length; i += FETCH_CHUNK) {
      const pipeline = this.redis.pipeline();
      for (const id of sorted.slice(i, i + FETCH_CHUNK)) pipeline.xrange(RUN_EVENTS_STREAM_KEY, id, id);
      for (const [err, reply] of (await pipeline.exec()) ?? []) {
        if (err) throw err;
        // Empty when the entry was trimmed away.
        for (const [id, fields] of reply as StreamEntry[]) {
          const eventIdx = fields.indexOf('event');
          if (eventIdx < 0) continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(fields[eventIdx + 1]) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (ev.category === 'content' && ev.runId === runId) content.push({ id, ev });
        }
      }
    }
    return content;
  }

  /**
   * Look up flowId for a run, org-scoped to prevent cross-tenant lookups.
   * Returns null if the run cannot be found.
   */
  async resolveFlowId(organizationId: string, flowRunId: string): Promise<string | null> {
    const run = await this.flowRunRead.findOne({
      where: { flowRunId, organizationId },
      select: { flowId: true },
    });
    return run?.flowId ?? null;
  }
}
