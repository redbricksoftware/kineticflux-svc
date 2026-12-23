import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as opentelemetry from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isPermanentTokenSvcError } from '../../token-svc/tokenSvcErrorClass.js';
import { aggregateUsageTraceKey, isUsageRecordUnreplayable, usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import { DroppedLlmUsageService, DROPPED_USAGE_REASON } from './droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from './flowRunVertexResult.service.js';

const BATCH = 200;
const MAX_AGE_HOURS = 24;
/**
 * The jobs of `usage-retry` try for 31 minutes, and have the exact numbers of each event;
 * this sweep only has their sum. So it takes no row that was written since. (svc-092-02)
 */
const QUIET_MINUTES = 40;

interface RetryRow {
  flowRunVertexResultId: string;
  organizationId: string;
  flowRunId: string;
  /** token-svc adds up the usage of a flow by it. */
  flowId: string | null;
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
  /** `createdAt` to the microsecond, which a Date does not have. */
  createdAtText: string;
  appliedEventSeqs: string[];
  parkedEventSeqs: string[];
  /** Number of individual LLM usage records folded into this row's tokens. */
  recordCount: number;
}

/** The `SELECT` column list both sweeps read — kept in one place so the retry
 *  window and the age-out belt can never drift into reading different fields.
 *  The marker is for the MissingOrgFilter guard, which watches `flow_runs`. */
const RETRY_ROW_COLUMNS = `/* @cross-org: usage retry sweep — bills the rows of every org */
              "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
              "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens",
              "modelSlug", "providerSlug", "providerSource", "tierKey", "tierVersion", "usageOccurredAt", "createdAt", "createdAt"::text AS "createdAtText",
              "appliedEventSeqs", "parkedEventSeqs", "recordCount",
              (SELECT r."flowId" FROM "flow_runs" r WHERE r."flowRunId" = "flow_run_vertex_results"."flowRunId") AS "flowId"`;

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
 * It is the only thing that bills from these rows. A second one at boot sent the sum of
 * all events under the key of the last, and speech usage without its duration, which cost
 * nothing and blocked the right retry. (svc-093-02, svc-093-03)
 *
 * Per spec §6.7: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md
 */
@Injectable()
export class UsageEventRetrySchedule {
  private readonly log = new Logger(UsageEventRetrySchedule.name);
  private readonly meteringFailuresCounter: Counter;
  /** The last row of a full batch: the next sweep goes on after it, so that rows which stay do not keep the others from their turn (svc-055-05). */
  private after: { createdAt: string; id: string } | null = null;

  constructor(
    @InjectRepository(FlowRunVertexResult)
    private readonly repo: Repository<FlowRunVertexResult>,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly droppedUsage: DroppedLlmUsageService,
    private readonly vertexResults: FlowRunVertexResultService,
  ) {
    // Same meter + metric as runEventsConsumer / UsageRetryProcessor, so a
    // failure to persist a durable trace is visible on the ONE dashboard ops
    // already watches for metering loss (ROULETTE-2B-FU(d)).
    const meter = opentelemetry.metrics.getMeter('kineticflux-svc');
    this.meteringFailuresCounter = meter.createCounter('kf_metering_failures_total', { description: 'Total metering event failures' });
  }

  /**
   * True when the row cannot be replayed as a faithful per-record submission.
   * Thin row-shape adapter over the shared `isUsageRecordUnreplayable` — see
   * that function for the full rationale.
   */
  private isUnreplayable(row: RetryRow): boolean {
    return isUsageRecordUnreplayable(row.recordCount, row.appliedEventSeqs.length);
  }

  /** Per-seq token-svc admin-usage bodies for a row, splitting aggregate tokens
   *  exactly (remainder to the first seqs) so totals are preserved.
   *
   *  The body is BOTH what gets POSTed live and what gets stored on a reject
   *  trace for later replay — one shape, so "what we stored" is by construction
   *  "what we sent". */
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
    return seqs.map((seq, i) => {
      // ROULETTE-2B-FU(a): derived through the shared helper, so this key is
      // byte-identical to the one consumer ingress and the BullMQ retry
      // processor derive for the same record. An unreplayable (aggregate) row
      // gets its own namespace instead — it is not record 0 and must never
      // claim record 0's key. Cross-path proof: usageIdempotencyKey.crossPath.spec.ts.
      const idempotencyKey = this.isUnreplayable(row) ? aggregateUsageTraceKey(row.flowRunId, row.vertexId, seq) : usageIdempotencyKey(row.flowRunId, row.vertexId, seq);
      return {
        seq,
        idempotencyKey,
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
          // ROULETTE-2B-FU(e): the served billing identity travels with the
          // retry, at full parity with live ingress (runEventsConsumer's
          // resolveUsage). Without it token-svc applied its no-context default
          // — billable, no waiver — so a BYO row (the org's own API key) got
          // re-POSTed as a chargeable line item on the retry path while the
          // live path correctly waived it, and a KF_TIER row silently recorded
          // zero credits instead of its tier charge.
          //
          // A NULL column is NOT defaulted to BYO here. On the live path a
          // missing providerSource means "the runner did not route through the
          // tier client", i.e. genuinely BYO; on this path it means "we never
          // persisted it" (legacy row / multi-record aggregate). Claiming a
          // waiver we have no record of would be a revenue leak, so an unknown
          // row falls through to token-svc's billable default instead.
          ...(row.providerSource ? { providerSource: row.providerSource } : {}),
          // token-svc REQUIRES both alongside providerSource=KF_TIER and 400s
          // (permanently → traced + parked, with this same body stored for
          // replay) if either is missing. That loud failure is the intended
          // outcome: better a durable trace than a silent zero-credit charge.
          ...(row.tierKey ? { tierKey: row.tierKey } : {}),
          ...(row.tierVersion ? { tierVersion: row.tierVersion } : {}),
          idempotencyKey,
          metadata: { flowRunId: row.flowRunId, ...(row.flowId ? { flowId: row.flowId } : {}), vertexId: row.vertexId, retried: true },
        },
      };
    });
  }

  private park(row: RetryRow, seq: string, what: string): Promise<void> {
    return this.vertexResults.parkEventSeq(row.organizationId, row.flowRunId, row.vertexId, seq).catch((e) => this.log.warn(`${what} failed row ${row.flowRunVertexResultId} seq ${seq}: ${(e as Error).message}`));
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'usage-event-retry' })
  async sweep(): Promise<void> {
    // Retry window: rows still needing billing within 24h. The drain filter
    // `NOT (appliedEventSeqs <@ parkedEventSeqs)` drops rows whose every applied
    // seq is already parked (permanently rejected / aged out) so they are never
    // re-selected or re-POSTed (ROULETTE-2B 8b, Hole 2). Rows that the checks below
    // would refuse every time are left out as well; the belt keeps a record of them.
    const rows: RetryRow[] = await this.repo.query(
      `SELECT ${RETRY_ROW_COLUMNS}
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" > NOW() - make_interval(hours => $2)
          AND COALESCE("updatedAt", "createdAt") < NOW() - make_interval(mins => $3)
          AND NOT ("appliedEventSeqs" <@ "parkedEventSeqs")
          AND "recordCount" = cardinality("appliedEventSeqs")
          AND "modelSlug" <> '' AND "providerSlug" <> ''
          AND ($4::timestamptz IS NULL OR ("createdAt", "flowRunVertexResultId") > ($4::timestamptz, $5::uuid))
        ORDER BY "createdAt" ASC, "flowRunVertexResultId" ASC
        LIMIT $1`,
      [BATCH, MAX_AGE_HOURS, QUIET_MINUTES, this.after?.createdAt ?? null, this.after?.id ?? null],
    );
    const last = rows.length === BATCH ? rows[BATCH - 1] : null;
    this.after = last && { createdAt: last.createdAtText, id: last.flowRunVertexResultId };

    if (rows.length > 0) {
      this.log.log(`usage-event-retry: sweeping ${rows.length} rows`);

      for (const row of rows) {
        if (row.appliedEventSeqs.length === 0) continue;
        // Two DISTINCT reasons a row must not be live-POSTed, logged separately
        // so a skipped row says which one applied (ROULETTE-2B-FU(e)).
        if (this.isUnreplayable(row)) {
          // Its tokens are a sum across several billable calls, so no per-record
          // body exists. The belt traces it as retry_age_out_unreplayable at 24h.
          this.log.warn(`skipping retry row ${row.flowRunVertexResultId}: not per-record replayable (recordCount=${row.recordCount}, appliedEventSeqs=${row.appliedEventSeqs.length})`);
          continue;
        }
        if (!row.modelSlug || !row.providerSlug) {
          // token-svc's resolvePriceAt cannot price an empty model — POSTing
          // would earn a permanent 400 round-trip for nothing.
          this.log.warn(`skipping retry row ${row.flowRunVertexResultId}: missing model/provider`);
          continue;
        }

        const parked = new Set(row.parkedEventSeqs);
        // Skip already-parked seqs — they are permanently rejected / aged out and
        // must never be re-POSTed (Hole 2).
        const bodies = this.perSeqBodies(row).filter((b) => !parked.has(b.seq));
        let lastEventId: string | null = null;
        let allSeqsSucceeded = true;

        for (const { seq, idempotencyKey, body } of bodies) {
          try {
            const resp = await this.tokenSvc.recordUsageAdmin(body as never);
            if (resp.id) lastEventId = resp.id;
            // Metering is off in token-svc: accepted, and there is no event to name. Parking ends it (svc-055-03).
            else await this.park(row, seq, 'park');
            await this.droppedUsage.resolveBilled(row.organizationId, idempotencyKey, resp.id).catch((e) => this.log.warn(`settling the record of ${idempotencyKey} failed: ${(e as Error).message}`));
          } catch (err) {
            if (isPermanentTokenSvcError(err)) {
              // Permanent: trace + PARK the seq so it drains and is never re-POSTed.
              // Park is GATED on the trace INSERT succeeding — if the durable reject
              // record fails to persist, parking anyway would silently lose the seq
              // with NO trace (the exact untraced-loss this campaign closes). Leave
              // it unparked on a trace failure so the next tick retries both.
              const traced = await this.droppedUsage
                .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason: DROPPED_USAGE_REASON.UPSTREAM_CATALOG_MISS, submissionBody: body })
                .then(() => true)
                .catch((e) => {
                  // ROULETTE-2B-FU(d): a failed trace is the one state where
                  // billing can still be lost (the seq stays unparked and is
                  // re-swept, but nothing durable exists yet), so it must be
                  // alertable — not log-only.
                  this.meteringFailuresCounter.add(1, { reason: 'reject_persist_failed', type: 'llm', org_id: row.organizationId });
                  this.log.warn(`reject-record persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`);
                  return false;
                });
              if (traced) {
                await this.park(row, seq, 'park');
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
      `SELECT ${RETRY_ROW_COLUMNS}
         FROM "flow_run_vertex_results"
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0
          AND "createdAt" <= NOW() - make_interval(hours => $2)
          AND COALESCE("updatedAt", "createdAt") < NOW() - make_interval(mins => $3)
          AND NOT ("appliedEventSeqs" <@ "parkedEventSeqs")
        ORDER BY "createdAt" ASC
        LIMIT $1`,
      [BATCH, MAX_AGE_HOURS, QUIET_MINUTES],
    );
    for (const row of agedRows) {
      const parked = new Set(row.parkedEventSeqs);
      // ROULETTE-2B-FU(b): the belt still traces EVERY aged-out row — silently
      // dropping one would reintroduce the billing loss this campaign closed —
      // but a row it cannot faithfully reconstruct is marked as such rather
      // than passed off as a replayable per-record submission. replayRejection
      // refuses these instead of forwarding a body token-svc is certain to
      // reject on its empty model.
      const reason = this.isUnreplayable(row) ? DROPPED_USAGE_REASON.RETRY_AGE_OUT_UNREPLAYABLE : DROPPED_USAGE_REASON.RETRY_AGE_OUT;
      for (const { seq, idempotencyKey, body } of this.perSeqBodies(row).filter((b) => !parked.has(b.seq))) {
        // Park is GATED on the trace INSERT succeeding — same no-park-without-trace
        // rule as the retry-window branch above. A trace failure leaves the seq
        // unparked so the next tick's belt SELECT re-traces it (self-heals).
        const traced = await this.droppedUsage
          .insertRejection({ organizationId: row.organizationId, flowRunId: row.flowRunId, vertexId: row.vertexId, idempotencyKey, reason, submissionBody: body })
          .then(() => true)
          .catch((e) => {
            this.meteringFailuresCounter.add(1, { reason: 'age_out_persist_failed', type: 'llm', org_id: row.organizationId });
            this.log.warn(`age-out reject persist failed row ${row.flowRunVertexResultId}: ${(e as Error).message}`);
            return false;
          });
        if (traced) {
          await this.park(row, seq, 'age-out park');
        }
      }
    }
  }
}
