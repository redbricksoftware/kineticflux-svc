import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isPermanentTokenSvcError } from '../../token-svc/tokenSvcErrorClass.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';

const BATCH = 200;
const MAX_AGE_HOURS = 24;
const AGE_OUT_TRACE_HORIZON_HOURS = 48; // scan window for the belt: rows aged 24h–48h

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
  usageOccurredAt: Date | null;
  createdAt: Date;
  appliedEventSeqs: string[];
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

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'usage-event-retry' })
  async sweep(): Promise<void> {
    const rows: RetryRow[] = await this.repo.query(
      `SELECT "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
              "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
              "modelSlug", "providerSlug", "usageOccurredAt", "createdAt", "appliedEventSeqs"
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" > NOW() - make_interval(hours => $2)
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

        const seqs = row.appliedEventSeqs;
        if (seqs.length === 0) continue;

        // svc-18-F2: Track per-seq success independently.  The old code tracked only
        // lastEventId (the last SUCCESSFUL call's response id) and wrote that back if
        // any seq succeeded.  This silently dropped un-recorded seqs: if seq-1 and
        // seq-2 succeed but seq-3 fails, the row was marked complete (usageEventId set
        // from seq-2's response) and seq-3 was never retried — silent, unrecoverable
        // billing data loss.  The fix: only mark the row complete when ALL seqs succeed.
        const bodies = this.perSeqBodies(row);
        let lastEventId: string | null = null;
        let allSeqsSucceeded = true;

        for (const { idempotencyKey, body } of bodies) {
          try {
            const resp = await this.tokenSvc.recordUsageAdmin(body as never);
            lastEventId = resp.id;
          } catch (err) {
            if (isPermanentTokenSvcError(err)) {
              // Permanent rejection: persist a durable reject record for this seq
              // instead of re-POSTing it every 5 minutes until age-out (ROULETTE-2B c).
              await this.droppedUsage
                .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason: 'upstream_catalog_miss', submissionBody: body })
                .catch((e) => this.log.warn(`reject-record persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`));
            } else {
              this.log.warn(`retry POST failed for row ${row.flowRunVertexResultId} seq ${idempotencyKey}: ${(err as Error).message}`);
              allSeqsSucceeded = false; // transient → re-sweep later
            }
          }
        }

        // Only mark the row as recorded when ALL seqs succeed.  If any seq failed
        // leave usageEventId NULL so the next sweep retries the whole row.  Each seq
        // uses a stable idempotencyKey so token-svc dedupes already-recorded seqs on
        // the next attempt — only the failed seqs incur real work.
        if (allSeqsSucceeded && lastEventId) {
          // Org-scope the writeback (flow_run_vertex_results is tenant-scoped). A bare
          // PK-only update is the anti-pattern the MissingOrgFilter guard flags; we
          // already carry the row's organizationId from the SELECT, so include it.
          await this.repo.update({ flowRunVertexResultId: row.flowRunVertexResultId, organizationId: row.organizationId }, { usageEventId: lastEventId });
        }
      }
    }

    // Belt-and-braces (ROULETTE-2B decision #4): rows that crossed the 24h retry
    // window still usageEventId IS NULL never get a durable trace otherwise — the
    // retry SELECT above simply stops returning them. Persist a per-seq
    // retry_age_out reject record. Idempotent on the usage idempotencyKey, so a
    // seq already traced as upstream_catalog_miss is a no-op here.
    const agedRows: RetryRow[] = await this.repo.query(
      `SELECT "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
              "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
              "modelSlug", "providerSlug", "usageOccurredAt", "createdAt", "appliedEventSeqs"
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" <= NOW() - make_interval(hours => $2)
          AND "createdAt" > NOW() - make_interval(hours => $3)
        ORDER BY "createdAt" ASC
        LIMIT $1`,
      [BATCH, MAX_AGE_HOURS, AGE_OUT_TRACE_HORIZON_HOURS],
    );
    for (const row of agedRows) {
      for (const { idempotencyKey, body } of this.perSeqBodies(row)) {
        await this.droppedUsage
          .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason: 'retry_age_out', submissionBody: body })
          .catch((e) => this.log.warn(`age-out reject persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`));
      }
    }
  }
}
