import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isPermanentTokenSvcError } from '../../token-svc/tokenSvcErrorClass.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from './flowRunVertexResult.service.js';

const BATCH = 200;
const MAX_AGE_HOURS = 24;

interface RetryRow {
  flowRunVertexResultId: string;
  organizationId: string;
  flowRunId: string;
  vertexId: string;
  inputTokens: string;
  outputTokens: string;
  cacheCreationTokens: string;
  cacheReadTokens: string;
  modelSlug: string | null;
  providerSlug: string | null;
  providerSource: string | null;
  tierKey: string | null;
  tierVersion: string | null;
  usageOccurredAt: Date | null;
  createdAt: Date;
  appliedEventSeqs: string[];
  parkedEventSeqs: string[];
}

/**
 * Every 5 minutes, sweep `flow_run_vertex_results` rows where `usageEventId`
 * IS NULL (using the partial index `idx_frvr_usage_event_id_null`) and replay
 * the token-svc POST. Rows are skipped after 24h to cap infinite retry loops.
 *
 * Token division: aggregate input/output/cacheWrite/cacheRead tokens are split
 * equally across each `appliedEventSeq` entry so the billing total is preserved.
 * The last successful event id from token-svc is written back — this removes
 * the row from the partial index on the next sweep.
 *
 * Per spec §6.7: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md
 */
@Injectable()
export class UsageEventRetrySchedule {
  private readonly log = new Logger(UsageEventRetrySchedule.name);

  constructor(
    @InjectRepository(FlowRunVertexResult)
    private readonly repo: Repository<FlowRunVertexResult>,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly droppedUsage: DroppedLlmUsageService,
    private readonly vertexResults: FlowRunVertexResultService,
  ) {}

  /** Per-seq token-svc admin-usage bodies for a row, splitting aggregate tokens
   *  exactly (remainder to the first seqs) so totals are preserved. */
  private perSeqBodies(row: RetryRow): Array<{ seq: string; idempotencyKey: string; body: Record<string, unknown> }> {
    const seqs = row.appliedEventSeqs;
    const n = seqs.length;
    if (n === 0) return [];
    // svc-18-F1: distribute the remainder rather than discarding it.
    // Integer division drops up to (n-1) tokens per field, biasing billing
    // downward when the aggregate isn't evenly divisible by n.  Instead, give
    // the first `remainder` seqs one extra token so total is preserved exactly.
    const split = (total: string): string[] => {
      const t = BigInt(total);
      const base = t / BigInt(n);
      const rem = t % BigInt(n);
      return seqs.map((_, idx) => (BigInt(idx) < rem ? (base + 1n).toString() : base.toString()));
    };
    const inS = split(row.inputTokens);
    const outS = split(row.outputTokens);
    const cwS = split(row.cacheCreationTokens);
    const crS = split(row.cacheReadTokens);
    return seqs.map((seq, i) => ({
      seq,
      idempotencyKey: `${row.flowRunId}:${row.vertexId}:${seq}`,
      body: {
        orgId: row.organizationId,
        name: `flow-run:${row.vertexId}`,
        occurredAt: (row.usageOccurredAt ?? row.createdAt).toISOString(),
        llm: row.providerSlug ?? '',
        model: row.modelSlug ?? '',
        inputTokens: inS[i],
        outputTokens: outS[i],
        cacheWriteTokens: cwS[i],
        cacheReadTokens: crS[i],
        idempotencyKey: `${row.flowRunId}:${row.vertexId}:${seq}`,
        metadata: { flowRunId: row.flowRunId, vertexId: row.vertexId, retried: true },
      },
    }));
  }

  /** Stored reject body for replay: the live body plus every served-identity field
   *  present on the row (providerSource, tierKey, tierVersion). This lets a parked
   *  record replay (Task 10) with its true served identity — critically for KF_TIER,
   *  where token-svc requires tierKey+tierVersion. tierKey/tierVersion are populated
   *  on the upsert by Task 8c; until then they are null and skipped. The LIVE POST
   *  body is left unchanged, so cron retry billing semantics do not shift. */
  private storedRejectBody(row: RetryRow, body: Record<string, unknown>): Record<string, unknown> {
    const enriched: Record<string, unknown> = { ...body };
    if (row.providerSource) enriched.providerSource = row.providerSource;
    if (row.tierKey) enriched.tierKey = row.tierKey;
    if (row.tierVersion) enriched.tierVersion = row.tierVersion;
    return enriched;
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'usage-event-retry' })
  async sweep(): Promise<void> {
    // Retry window: rows still needing billing within 24h. The drain filter
    // `NOT (appliedEventSeqs <@ parkedEventSeqs)` drops rows whose every applied
    // seq is already parked (permanently rejected / aged out) so they are never
    // re-selected or re-POSTed (ROULETTE-2B 8b, Hole 2).
    const rows: RetryRow[] = await this.repo.query(
      `SELECT "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
              "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
              "modelSlug", "providerSlug", "providerSource", "tierKey", "tierVersion", "usageOccurredAt", "createdAt",
              "appliedEventSeqs", "parkedEventSeqs"
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" > NOW() - make_interval(hours => $2)
          AND NOT ("appliedEventSeqs" <@ "parkedEventSeqs")
        ORDER BY "createdAt" ASC
        LIMIT $1`,
      [BATCH, MAX_AGE_HOURS],
    );

    if (rows.length > 0) {
      this.log.log(`usage-event-retry: sweeping ${rows.length} rows`);

      for (const row of rows) {
        if (!row.modelSlug || !row.providerSlug) {
          this.log.warn(`skipping retry row ${row.flowRunVertexResultId}: missing model/provider`);
          continue;
        }
        if (row.appliedEventSeqs.length === 0) continue;

        const parked = new Set(row.parkedEventSeqs);
        // Skip already-parked seqs — they are permanently rejected / aged out and
        // must never be re-POSTed (Hole 2).
        const bodies = this.perSeqBodies(row).filter((b) => !parked.has(b.seq));
        let lastEventId: string | null = null;
        let allSeqsSucceeded = true;

        for (const { seq, idempotencyKey, body } of bodies) {
          try {
            const resp = await this.tokenSvc.recordUsageAdmin(body as never);
            lastEventId = resp.id;
          } catch (err) {
            if (isPermanentTokenSvcError(err)) {
              // Permanent: trace + PARK the seq so it drains and is never re-POSTed.
              // Park is GATED on the trace INSERT succeeding — if the durable reject
              // record fails to persist, parking anyway would silently lose the seq
              // with NO trace (the exact untraced-loss this campaign closes). Leave
              // it unparked on a trace failure so the next tick retries both.
              const traced = await this.droppedUsage
                .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason: 'upstream_catalog_miss', submissionBody: this.storedRejectBody(row, body) })
                .then(() => true)
                .catch((e) => {
                  this.log.warn(`reject-record persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`);
                  return false;
                });
              if (traced) {
                await this.vertexResults.parkEventSeq(row.organizationId, row.flowRunId, row.vertexId, seq).catch((e) => this.log.warn(`park failed row ${row.flowRunVertexResultId} seq ${seq}: ${(e as Error).message}`));
              }
            } else {
              this.log.warn(`retry POST failed for row ${row.flowRunVertexResultId} seq ${idempotencyKey}: ${(err as Error).message}`);
              allSeqsSucceeded = false; // transient → re-sweep later
            }
          }
        }

        // Mark the row billed only when every NON-parked seq succeeded (parked
        // seqs have durable reject records; the row drains via usageEventId here
        // or via the `<@` filter once all seqs are parked).
        if (allSeqsSucceeded && lastEventId) {
          await this.repo.update({ flowRunVertexResultId: row.flowRunVertexResultId, organizationId: row.organizationId }, { usageEventId: lastEventId });
        }
      }
    }

    // Belt-and-braces (decision #4 + 8b Hole 1): rows that crossed the 24h retry
    // window still usageEventId IS NULL and not fully parked. Trace each unparked
    // seq (retry_age_out) AND park it — parking makes the row drain, so there is
    // NO upper bound: the belt advances 200/tick through any backlog with no loss.
    const agedRows: RetryRow[] = await this.repo.query(
      `SELECT "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
              "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
              "modelSlug", "providerSlug", "providerSource", "tierKey", "tierVersion", "usageOccurredAt", "createdAt",
              "appliedEventSeqs", "parkedEventSeqs"
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" <= NOW() - make_interval(hours => $2)
          AND NOT ("appliedEventSeqs" <@ "parkedEventSeqs")
        ORDER BY "createdAt" ASC
        LIMIT $1`,
      [BATCH, MAX_AGE_HOURS],
    );
    for (const row of agedRows) {
      const parked = new Set(row.parkedEventSeqs);
      for (const { seq, idempotencyKey, body } of this.perSeqBodies(row).filter((b) => !parked.has(b.seq))) {
        // Park is GATED on the trace INSERT succeeding — same no-park-without-trace
        // rule as the retry-window branch above. A trace failure leaves the seq
        // unparked so the next tick's belt SELECT re-traces it (self-heals).
        const traced = await this.droppedUsage
          .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason: 'retry_age_out', submissionBody: this.storedRejectBody(row, body) })
          .then(() => true)
          .catch((e) => {
            this.log.warn(`age-out reject persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`);
            return false;
          });
        if (traced) {
          await this.vertexResults.parkEventSeq(row.organizationId, row.flowRunId, row.vertexId, seq).catch((e) => this.log.warn(`age-out park failed row ${row.flowRunVertexResultId} seq ${seq}: ${(e as Error).message}`));
        }
      }
    }
  }
}
