import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { UsageRetryJobData } from '../processors/usage-retry.processor.js';
import { isUsageRecordUnreplayable, usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import { isRunEventsConsumerEnabled } from '../runEvents.constants.js';

/**
 * Boot-time reconciler: finds FlowRunVertexResult rows with costMicros > 0
 * and usageEventId IS NULL within the last 24 hours and re-enqueues them for
 * retry. These are rows whose initial token-svc POST failed (e.g., token-svc
 * was temporarily down) and whose retry was never enqueued (pod crashed, etc.).
 *
 * Spec: meta/docs/superpowers/specs/2026-05-24-metering-and-usage-alerts-design.md §4.6
 */
@Injectable()
export class UsageRetryReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageRetryReconciler.name);

  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly readRepo: Repository<FlowRunVertexResult>,
    @InjectQueue('usage-retry') private readonly usageRetryQueue: Queue,
    // svc-31-F4: tokenSvc was injected here but never used — the reconciler only
    // enqueues jobs; the actual token-svc POST happens in the processor.  Removed
    // to eliminate the dead DI coupling (the module no longer needs to provide it).
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!isRunEventsConsumerEnabled()) {
      // Same gate as the consumer read loop: a metering-disabled replica (and
      // route-level e2e suites) must not scan for orphans and enqueue retries,
      // or a stray re-enqueued POST trips a nock-disabled token-svc.
      this.logger.log('UsageRetryReconciler skipped (RUN_EVENTS_CONSUMER_ENABLED=false)');
      return;
    }
    try {
      await this.reconcile();
    } catch (err) {
      // Non-fatal: log and continue. The next pod restart will retry.
      this.logger.warn(`UsageRetryReconciler boot scan failed: ${(err as Error).message}`);
    }
  }

  private async reconcile(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // Cross-org by design: the reconciler sweeps all orgs to find orphaned rows.
    const orphans = await this.readRepo.find({
      where: {
        usageEventId: IsNull(),
        costMicros: MoreThan('0'),
        createdAt: MoreThan(cutoff),
      },
      select: {
        flowRunId: true,
        vertexId: true,
        organizationId: true,
        costMicros: true,
        modelSlug: true,
        providerSlug: true,
        inputTokens: true,
        outputTokens: true,
        cacheCreationTokens: true,
        cacheReadTokens: true,
        usageOccurredAt: true,
        // The served billing identity. Omitting these from the SELECT is what
        // made the leak below structural rather than a body-building slip — an
        // unselected column is undefined on the hydrated row, so no downstream
        // code could have carried it.
        providerSource: true,
        tierKey: true,
        tierVersion: true,
        // reconciler-recordcount-divergence: needed to detect a row this scan
        // cannot faithfully replay under record 0's key — see the
        // isUsageRecordUnreplayable check in the loop below. Same structural
        // lesson as providerSource/tierKey/tierVersion above: an unselected
        // column reads as `undefined`/falls to the type default, which is
        // exactly what made this check inferrable-but-wrong before.
        recordCount: true,
        appliedEventSeqs: true,
      },
    });

    const llmOrphans = orphans.filter((r) => BigInt(r.costMicros ?? '0') > 0n);

    if (llmOrphans.length === 0) return;

    this.logger.log(`UsageRetryReconciler found ${llmOrphans.length} orphaned LLM usage rows; enqueuing retries`);

    for (const row of llmOrphans) {
      // reconciler-recordcount-divergence: a row is per-record replayable only
      // when every applied event contributed exactly one usage record — see
      // isUsageRecordUnreplayable for the full rationale, shared with the
      // sibling 5-minute cron (usage-event-retry.schedule.ts) so the two paths
      // cannot drift on this rule. This is the EXPLICIT signal and must run
      // BEFORE the modelSlug/providerSlug check below: modelSlug/providerSlug
      // are written via COALESCE(new, "existing") on every applied event
      // (flowRunVertexResult.service.ts's upsert), so once an EARLIER event
      // sets a non-null slug it survives every LATER event on the same row —
      // including a later event whose OWN resolution nulled it (aggregateUsageResults
      // unconditionally nulls modelSlug/providerSlug for any event that itself
      // folded 2+ records). recordCount keeps accumulating across every applied
      // event regardless. So a row can end up per-record-UNREPLAYABLE
      // (recordCount != appliedEventSeqs.length) while still carrying a non-null
      // slug from an earlier single-record event — the null-check alone would
      // wave it through and this scan would re-enqueue it under record 0's
      // idempotency key, double-billing whichever record's own per-record
      // trace survives elsewhere.
      if (isUsageRecordUnreplayable(row.recordCount, row.appliedEventSeqs.length)) {
        this.logger.warn(`UsageRetryReconciler skipping orphan flowRunId=${row.flowRunId} vertexId=${row.vertexId}: not per-record replayable (recordCount=${row.recordCount}, appliedEventSeqs=${row.appliedEventSeqs.length})`);
        continue;
      }
      // SVC-BUG-006: a DISTINCT, second reason to skip — a genuinely
      // per-record-replayable row that still has no model/provider (e.g. a
      // non-LLM vertex that slipped past the costMicros filter, or a legacy
      // row). token-svc's resolvePriceAt cannot price an empty model, so
      // enqueueing would only earn a permanent 400 round-trip for nothing.
      if (!row.modelSlug || !row.providerSlug) {
        this.logger.warn(`UsageRetryReconciler skipping orphan flowRunId=${row.flowRunId} vertexId=${row.vertexId}: missing model/provider`);
        continue;
      }
      // The sequence it was billed under. `eventSeq` is only the order of the events, and
      // the last one may have carried no usage (runner-185-01).
      const billedSeq = row.appliedEventSeqs.at(-1);
      if (billedSeq === undefined) continue;
      try {
        const body = {
          orgId: row.organizationId,
          name: `flow-run:${row.vertexId}`,
          occurredAt: row.usageOccurredAt?.toISOString() ?? new Date().toISOString(),
          llm: row.providerSlug ?? '',
          model: row.modelSlug ?? '',
          inputTokens: String(row.inputTokens ?? 0),
          outputTokens: String(row.outputTokens ?? 0),
          cacheWriteTokens: String(row.cacheCreationTokens ?? 0),
          cacheReadTokens: String(row.cacheReadTokens ?? 0),
          // ROULETTE-2B-FU(e) parity: token-svc waives Flux Credits only when
          // the submission SAYS providerSource=BYO. Omitting the field earned
          // token-svc's no-context default — billable, no waiver — so this boot
          // scan re-billed an org running on its OWN API key for usage live
          // ingress had correctly waived. A KF_TIER row leaked the mirror image:
          // without tierKey/tierVersion it recorded zero credits instead of its
          // tier charge. The cron retry path fixed this in b2a9845b; the boot
          // scan is the third path and had been missed.
          //
          // A NULL column is NOT defaulted to BYO. On the live path a missing
          // providerSource means "the runner did not route through the tier
          // client", i.e. genuinely BYO; on a persisted row it means "we never
          // stored it" (legacy row). Claiming a waiver we have no record of is a
          // revenue leak, so an unknown row falls through to token-svc's
          // billable default instead.
          ...(row.providerSource ? { providerSource: row.providerSource } : {}),
          // token-svc REQUIRES both alongside providerSource=KF_TIER and 400s if
          // either is missing. That permanent error is the intended outcome —
          // the processor traces it via insertRejection and parks the seq, so a
          // half-populated KF_TIER row fails loud rather than silently charging
          // zero credits.
          ...(row.tierKey ? { tierKey: row.tierKey } : {}),
          ...(row.tierVersion ? { tierVersion: row.tierVersion } : {}),
          // ROULETTE-2B-FU(a): derived through the shared helper so this key is
          // byte-identical to the one live ingress, the cron window and the
          // age-out belt derive for the same record. The hand-rolled literal
          // this replaces already produced the same string for record 0 (the
          // only shape a single-eventSeq row can take), so replay identity for
          // previously-parked rows is unchanged — but the grammar now lives in
          // exactly one place.
          idempotencyKey: usageIdempotencyKey(row.flowRunId, row.vertexId, billedSeq),
          metadata: { flowRunId: row.flowRunId, vertexId: row.vertexId },
        };
        const jobData: UsageRetryJobData = {
          type: 'llm',
          body,
          orgId: row.organizationId,
          flowRunId: row.flowRunId,
          vertexId: row.vertexId,
          // It is a Postgres bigint; TypeORM hydrates it as a string. Pass
          // it through verbatim — a Number() coercion would lose precision above
          // 2^53 and break the downstream backfill UPDATE (P0.3).
          eventSeq: billedSeq,
        };
        await this.usageRetryQueue.add('usage-retry', jobData, {
          delay: 5_000,
          attempts: 3,
          backoff: { type: 'exponential', delay: 30_000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        });
      } catch (err) {
        this.logger.warn(`Failed to enqueue reconciler retry for flowRunId=${row.flowRunId} vertexId=${row.vertexId}: ${(err as Error).message}`);
      }
    }
  }
}
