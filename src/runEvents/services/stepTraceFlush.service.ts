import { Injectable, Inject, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { stepTraceKey } from '../../artifacts/artifact.constants.js';
import { vertexPayloadRetentionDays } from '../../flowRunVertexResults/services/vertexPayloadPurge.schedule.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { S3ArtifactStore } from '../../artifacts/services/s3-artifact-store.service.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_STREAM_KEY } from '../runEvents.constants.js';
import { xrange, xdel } from './redisStreamHelpers.js';

/**
 * SVC-PERF-015: XRANGE page size for flushIfPresent's stream scan. Without a
 * COUNT the call returns every entry from rangeStart to the tail of the
 * single SHARED (all-runs) stream in one array — on a high-throughput
 * platform that can be the whole ~100k-entry MAXLEN window, spiking memory
 * and stalling the single-threaded persistence read loop that awaits this
 * call. Paging bounds each individual XRANGE call's result size; the total
 * entries scanned across pages is unchanged, but no single call holds more
 * than PAGE_SIZE entries in memory and the event loop gets a chance to
 * process other work between pages.
 */
const XRANGE_PAGE_SIZE = 1000;

/**
 * Flushes content-block events for a completed run into a JSONL artifact.
 *
 * Algorithm (spec §7.2):
 *   1. Idempotency check — if a step-trace row already exists, return early.
 *   2. XRANGE the shared stream, filter entries with category='content' AND runId match.
 *   3. If zero content entries, return early (common path for non-AI flows).
 *   4. Serialize as JSONL (insertion order = ts order).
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

  async flushIfPresent(runId: string, organizationId: string, flowId: string): Promise<void> {
    // Step 1: Idempotency guard — MUST run first, before any other side effects.
    // Terminal-handler replays (StartupReconciler pattern) must not duplicate rows.
    const exists = await this.runArtifactService.existsStepTrace(organizationId, runId);
    if (exists) {
      this.logger.log(`step-trace already flushed for run runId=${runId} org=${organizationId}; skipping`);
      return;
    }

    // Step 2: XRANGE the shared stream bounded to the run's approximate start.
    // The svc uses a single shared stream (all runs); scanning '-' to '+' would
    // be O(total-stream). Instead, use the run's enqueuedAt timestamp (ms epoch)
    // as the lower XRANGE bound: stream IDs are '<ms>-<seq>', so '<enqueuedMs>-0'
    // skips all entries produced before the run started. We still filter by
    // runId below to drop other runs' concurrent entries in this window.
    const runRow = await this.flowRunRead.findOne({
      where: { flowRunId: runId, organizationId },
      select: { enqueuedAt: true },
    });
    // Fall back to '0-0' (scan from stream head) only if the row isn't visible —
    // this is safe but slower; in normal operation the row is always found.
    const rangeStart = runRow?.enqueuedAt ? `${runRow.enqueuedAt.getTime()}-0` : '0-0';

    // SVC-PERF-015: page through the range in PAGE_SIZE-bounded chunks
    // instead of one unbounded XRANGE call. `(<id>` is Redis's exclusive
    // start-of-range syntax, so the next page never re-fetches the last
    // entry of the previous one.
    const contentEntries: Array<{ id: string; ev: Record<string, unknown> }> = [];
    let cursor = rangeStart;
    for (;;) {
      const page = await xrange(this.redis, RUN_EVENTS_STREAM_KEY, cursor, '+', XRANGE_PAGE_SIZE);
      if (page.length === 0) break;

      for (const [id, fields] of page) {
        const eventIdx = fields.indexOf('event');
        if (eventIdx < 0) continue;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(fields[eventIdx + 1]) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (ev.category === 'content' && ev.runId === runId) {
          contentEntries.push({ id, ev });
        }
      }

      if (page.length < XRANGE_PAGE_SIZE) break; // drained
      cursor = `(${page[page.length - 1][0]}`;
    }

    // Step 3: No-op if no content events (common path for non-AI flows).
    if (contentEntries.length === 0) return;

    // Step 4: Serialize as JSONL. XRANGE returns insertion order = ts order.
    const jsonl = contentEntries
      .map(({ ev }) =>
        JSON.stringify({
          vertexId: ev.vertexId,
          ts: ev.ts,
          block: ev.block,
          ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
          ...(ev.agentDepth !== undefined ? { agentDepth: ev.agentDepth } : {}),
        }),
      )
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

    // Step 8: Emit for the mutation audit consumer.
    this.kfEvents.emit('step_trace.flushed', {
      runId,
      organizationId,
      flowId,
      blockCount: contentEntries.length,
      sizeBytes: body.byteLength,
    });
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
