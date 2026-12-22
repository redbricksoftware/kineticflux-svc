import type { Repository } from 'typeorm';
import type { Job, Queue } from 'bullmq';
import { BadRequestException, Logger } from '@nestjs/common';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { UsageRetryReconciler } from './usage-retry-reconciler.service.js';
import { usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import { UsageRetryProcessor, type UsageRetryJobData } from '../processors/usage-retry.processor.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';

// svc-31-F4: TokenSvcClientService was unused in UsageRetryReconciler (the actual
// token-svc POST happens in the processor, not here).  Removed from constructor.

function makeRepo(rows: unknown[] = []) {
  return {
    find: jest.fn().mockResolvedValue(rows),
  };
}

function makeQueue(): { add: jest.Mock<Promise<void>, [string, UsageRetryJobData, Record<string, unknown>]> } {
  return {
    add: jest.fn<Promise<void>, [string, UsageRetryJobData, Record<string, unknown>]>().mockResolvedValue(undefined),
  };
}

describe('UsageRetryReconciler', () => {
  it('enqueues orphaned vertex results on boot', async () => {
    const orphanedRows = [
      {
        flowRunId: 'run-1',
        vertexId: 'v1',
        organizationId: 'org-1',
        costMicros: '5000',
        // bigint above 2^53 — a Number() coercion here would corrupt it (P0.3).
        eventSeq: '170000000000000123',
        modelSlug: 'claude-3-5-sonnet',
        providerSlug: 'anthropic',
        inputTokens: '100',
        outputTokens: '50',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        // One record from one applied event ⇒ per-record replayable.
        appliedEventSeqs: ['170000000000000123'],
        recordCount: 1,
      },
    ];
    const repo = makeRepo(orphanedRows);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    // eventSeq is enqueued as the EXACT string from the row — never Number()-coerced,
    // which would lose precision and break the downstream backfill UPDATE (P0.3).
    expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ type: 'llm', flowRunId: 'run-1', vertexId: 'v1', eventSeq: '170000000000000123' }), expect.objectContaining({ delay: 5_000, attempts: 3 }));
  });

  // A later event without usage moves `eventSeq` on, and an event with an id of its own
  // is billed under that. What was billed is in `appliedEventSeqs` (runner-185-01).
  it('repeats the key the usage was first sent with, not one made from the order of the events', async () => {
    const row = {
      flowRunId: 'run-1',
      vertexId: 'v1',
      organizationId: 'org-1',
      costMicros: '5000',
      eventSeq: '170000000000000123',
      modelSlug: 'claude-3-5-sonnet',
      providerSlug: 'anthropic',
      appliedEventSeqs: ['4611686018427387999'],
      recordCount: 1,
    };
    const queue = makeQueue();
    await new UsageRetryReconciler(makeRepo([row]) as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();
    const job = queue.add.mock.calls[0][1];
    expect(job.eventSeq).toBe('4611686018427387999');
    expect(job.body.idempotencyKey).toBe(usageIdempotencyKey('run-1', 'v1', '4611686018427387999'));
  });

  it('does nothing when no orphans exist', async () => {
    const repo = makeRepo([]);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('SVC-BUG-006: skips a replayable row with no model (DISTINCT from the recordCount check below) instead of re-enqueuing with empty model/llm', async () => {
    const orphanedRows = [
      {
        flowRunId: 'run-agg',
        vertexId: 'v-agg',
        organizationId: 'org-1',
        costMicros: '9000',
        eventSeq: '1',
        modelSlug: null,
        providerSlug: null,
        inputTokens: '10',
        outputTokens: '5',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        // Per-record replayable (1 record from 1 applied event) — isolates this
        // test to the modelSlug/providerSlug guard, not the recordCount one.
        appliedEventSeqs: ['1'],
        recordCount: 1,
      },
      {
        flowRunId: 'run-single',
        vertexId: 'v-single',
        organizationId: 'org-1',
        costMicros: '5000',
        eventSeq: '2',
        modelSlug: 'claude-3-5-sonnet',
        providerSlug: 'anthropic',
        inputTokens: '100',
        outputTokens: '50',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        appliedEventSeqs: ['2'],
        recordCount: 1,
      },
    ];
    const repo = makeRepo(orphanedRows);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    // Only the single-model row is enqueued; the null-model row is skipped.
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ flowRunId: 'run-single' }), expect.anything());
    expect(queue.add).not.toHaveBeenCalledWith('usage-retry', expect.objectContaining({ flowRunId: 'run-agg' }), expect.anything());
  });

  // ─── reconciler-recordcount-divergence: the recordCount replayability check ─
  describe('recordCount replayability (mirrors the cron sweep — closes the double-enqueue class)', () => {
    function unreplayableRow(overrides: Record<string, unknown> = {}) {
      return {
        flowRunId: 'run-multi',
        vertexId: 'v-multi',
        organizationId: 'org-1',
        costMicros: '9000',
        eventSeq: '5',
        // Non-null slugs — the exact scenario the old null-check inference
        // could not catch: modelSlug/providerSlug are COALESCE-written per
        // applied event, so a non-null value set by an earlier event survives
        // even once a later event pushes recordCount ahead of
        // appliedEventSeqs.length (see the reconciler's own comment on this
        // check for the full mechanism) — the row still isn't per-record
        // replayable even though it isn't carrying null slugs.
        modelSlug: 'claude-sonnet-4-6',
        providerSlug: 'anthropic',
        inputTokens: '300',
        outputTokens: '150',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        appliedEventSeqs: ['5'],
        recordCount: 3,
        ...overrides,
      };
    }

    it('skips a multi-record row with non-null model/provider slugs before it can enqueue a summed body under record 0s key', async () => {
      const repo = makeRepo([unreplayableRow()]);
      const queue = makeQueue();
      const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

      await reconciler.onApplicationBootstrap();

      expect(queue.add).not.toHaveBeenCalled();
    });

    it('logs the actual reason and the two numbers behind it, so the skip is readable without re-deriving it from the row', async () => {
      const repo = makeRepo([unreplayableRow()]);
      const queue = makeQueue();
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

      await reconciler.onApplicationBootstrap();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not per-record replayable (recordCount=3, appliedEventSeqs=1)'));
    });

    // Negative control: the SAME shape (non-null slugs, costMicros > 0) but
    // recordCount matching appliedEventSeqs.length — proves the check above
    // is really gated on the mismatch, not vacuously skipping every row.
    it('still enqueues a per-record-replayable row with the SAME non-null slugs (negative control)', async () => {
      const repo = makeRepo([unreplayableRow({ recordCount: 1 })]);
      const queue = makeQueue();
      const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

      await reconciler.onApplicationBootstrap();

      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ flowRunId: 'run-multi' }), expect.anything());
    });

    // A row can accumulate MULTIPLE applied events (Loop iterations), each
    // contributing exactly one record — recordCount still equals
    // appliedEventSeqs.length, so it stays replayable.
    it('a row with multiple applied events, one record each, is still replayable', async () => {
      const repo = makeRepo([unreplayableRow({ appliedEventSeqs: ['5', '6'], recordCount: 2 })]);
      const queue = makeQueue();
      const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

      await reconciler.onApplicationBootstrap();

      expect(queue.add).toHaveBeenCalledTimes(1);
    });
  });

  // SEC-B-01 (security review, Flux B Task 21): the read-side masking added
  // in FlowRunVertexResultService.toDTO (which nulls modelSlug/providerSlug
  // for a KF_TIER row) must NEVER affect this boot-time reconciler — the
  // retry job body it enqueues requires full-fidelity billing identity
  // regardless of the row's providerSource. This reconciler's TypeORM
  // `select` does not include providerSource and never calls toDTO, so
  // masking cannot reach it structurally — this test pins that invariant
  // against regression.
  it('SEC-B-01 pin: enqueues the REAL (unmasked) modelSlug/providerSlug even for a row that would be masked on read (providerSource=KF_TIER)', async () => {
    const orphanedRows = [
      {
        flowRunId: 'run-kf',
        vertexId: 'v-kf',
        organizationId: 'org-1',
        costMicros: '9000',
        eventSeq: '3',
        modelSlug: 'claude-sonnet-4-6',
        providerSlug: 'anthropic',
        providerSource: 'KF_TIER',
        inputTokens: '10',
        outputTokens: '5',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        appliedEventSeqs: ['3'],
        recordCount: 1,
      },
    ];
    const repo = makeRepo(orphanedRows);
    const queue = makeQueue();
    const reconciler = new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue);

    await reconciler.onApplicationBootstrap();

    expect(queue.add).toHaveBeenCalledTimes(1);
    const jobData = queue.add.mock.calls[0][1];
    expect(jobData.body['llm']).toBe('anthropic');
    expect(jobData.body['model']).toBe('claude-sonnet-4-6');
  });

  /**
   * ROULETTE-2B-FU(e) landed the BYO-waiver fix on the cron retry path and on
   * live ingress (svc b2a9845b) but not here. token-svc waives Flux Credits
   * only when the submission SAYS providerSource=BYO; a body that omits the
   * field gets token-svc's no-context default — billable, no waiver — so this
   * boot scan re-billed an org running on its OWN API key for usage the live
   * path had correctly waived. The mirror leak existed too: a KF_TIER row
   * without tierKey/tierVersion records zero credits instead of its tier charge.
   *
   * Both halves are pinned: the fields must be REQUESTED from the DB (the
   * original bug was structural — the TypeORM `select` never asked for them, so
   * no amount of body-building could have carried them) and must then travel on
   * the enqueued body.
   */
  describe('served billing identity travels with the boot-scan retry (parity with cron b2a9845b)', () => {
    const IDENTITY_COLUMNS = ['providerSource', 'tierKey', 'tierVersion'] as const;

    function row(overrides: Record<string, unknown> = {}) {
      return {
        flowRunId: 'run-1',
        vertexId: 'v1',
        organizationId: 'org-1',
        costMicros: '5000',
        eventSeq: '170000000000000123',
        modelSlug: 'claude-sonnet-4-6',
        providerSlug: 'anthropic',
        inputTokens: '100',
        outputTokens: '50',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
        appliedEventSeqs: ['170000000000000123'],
        recordCount: 1,
        ...overrides,
      };
    }

    it.each(IDENTITY_COLUMNS)('asks the DB for %s — a column never selected can never reach the body', async (column) => {
      const repo = makeRepo([]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      const select = (repo.find.mock.calls[0][0] as { select: Record<string, boolean> }).select;
      expect(select[column]).toBe(true);
    });

    // reconciler-recordcount-divergence: the ORIGINAL structural bug (this
    // check has no knowledge of recordCount at all) was, by the same class of
    // mistake, a column never selected — pin it the same way.
    it.each(['recordCount', 'appliedEventSeqs'] as const)('asks the DB for %s — needed by the recordCount replayability check', async (column) => {
      const repo = makeRepo([]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      const select = (repo.find.mock.calls[0][0] as { select: Record<string, boolean> }).select;
      expect(select[column]).toBe(true);
    });

    it('carries providerSource=BYO so token-svc waives the credits instead of re-billing the org', async () => {
      const repo = makeRepo([row({ providerSource: 'BYO' })]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      expect(queue.add.mock.calls[0][1].body['providerSource']).toBe('BYO');
    });

    it('carries providerSource + tierKey + tierVersion for a KF_TIER row', async () => {
      const repo = makeRepo([row({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' })]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      const body = queue.add.mock.calls[0][1].body;
      expect(body['providerSource']).toBe('KF_TIER');
      expect(body['tierKey']).toBe('FOCUS');
      expect(body['tierVersion']).toBe('1.0');
    });

    /**
     * A NULL providerSource is deliberately NOT defaulted to BYO — same call as
     * the cron path. On live ingress a missing value means "the runner did not
     * tier-route", i.e. genuinely BYO; on a persisted row it means "we never
     * stored it" (legacy row). Claiming a waiver with no record of one is a
     * revenue leak, so an unknown row falls through to token-svc's billable
     * default rather than being handed a free pass.
     */
    it('omits providerSource entirely when the column is NULL rather than assuming BYO', async () => {
      const repo = makeRepo([row({ providerSource: null, tierKey: null, tierVersion: null })]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      const body = queue.add.mock.calls[0][1].body;
      for (const column of IDENTITY_COLUMNS) expect(body).not.toHaveProperty(column);
    });

    /**
     * ROULETTE-2B-FU(a): the key comes from the shared helper, not a local
     * template literal. The hand-rolled form this replaces was already
     * byte-identical for record 0, so replay identity for rows parked before
     * this change is unchanged — but a future edit to the grammar must now
     * reach every path at once instead of silently forking this one.
     */
    it('derives the idempotency key through the shared helper', async () => {
      const repo = makeRepo([row()]);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      expect(queue.add.mock.calls[0][1].body['idempotencyKey']).toBe(usageIdempotencyKey('run-1', 'v1', '170000000000000123'));
    });
  });

  /**
   * Owed by 73320bb6 (reconciler BYO fix): no end-to-end test exercised
   * KF_TIER-missing-tier-fields → token-svc 400 → trace+park on the
   * RECONCILER path — it held by construction from UsageRetryProcessor's
   * permanent-error handling (exercised elsewhere, e.g.
   * usage-retry.processor.spec.ts) but was never driven end-to-end starting
   * from a REAL reconciler boot scan. This drives both real services in
   * sequence: the reconciler enqueues the job a KF_TIER row with no
   * tierKey/tierVersion produces, then that EXACT job is handed to a real
   * UsageRetryProcessor whose mocked token-svc client rejects it the way the
   * real one does (token-svc requires both fields alongside
   * providerSource=KF_TIER and 400s if either is missing).
   */
  describe('boot-scan reconciler → processor end-to-end (KF_TIER-missing-tier-fields)', () => {
    it('a KF_TIER row missing tierKey/tierVersion is enqueued, then the processor traces + parks it on the resulting token-svc 400', async () => {
      const orphanedRows = [
        {
          flowRunId: 'run-halftier',
          vertexId: 'v-halftier',
          organizationId: 'org-1',
          costMicros: '9000',
          eventSeq: '170000000000000999',
          modelSlug: 'claude-sonnet-4-6',
          providerSlug: 'anthropic',
          // Half-populated: providerSource says KF_TIER but tierKey/tierVersion
          // are missing — exactly the shape token-svc's DTO 400s on.
          providerSource: 'KF_TIER',
          tierKey: null,
          tierVersion: null,
          inputTokens: '100',
          outputTokens: '50',
          cacheCreationTokens: '0',
          cacheReadTokens: '0',
          usageOccurredAt: new Date('2026-05-24T00:00:00Z'),
          appliedEventSeqs: ['170000000000000999'],
          recordCount: 1,
        },
      ];
      const repo = makeRepo(orphanedRows);
      const queue = makeQueue();
      await new UsageRetryReconciler(repo as unknown as Repository<FlowRunVertexResult>, queue as unknown as Queue).onApplicationBootstrap();

      expect(queue.add).toHaveBeenCalledTimes(1);
      const [, enqueuedJobData] = queue.add.mock.calls[0];
      // Sanity: the body really is the half-populated shape under test — a
      // silently-fixed reconciler (e.g. one that started defaulting tierKey)
      // would make the rest of this test pass vacuously.
      expect(enqueuedJobData.body).toMatchObject({ providerSource: 'KF_TIER' });
      expect(enqueuedJobData.body).not.toHaveProperty('tierKey');
      expect(enqueuedJobData.body).not.toHaveProperty('tierVersion');

      // token-svc's real behavior for this exact shape: PostAdminUsageDTO
      // requires tierKey+tierVersion alongside providerSource=KF_TIER, so the
      // admin usage endpoint 400s (permanent — see tokenSvcErrorClass.ts).
      const tokenSvc = { recordUsageAdmin: jest.fn().mockRejectedValue(new BadRequestException('tierKey and tierVersion are required when providerSource is KF_TIER')) };
      const vertexResultSvc = { setUsageEventId: jest.fn().mockResolvedValue(undefined), parkEventSeq: jest.fn().mockResolvedValue(undefined) };
      const droppedUsage = { insertRejection: jest.fn().mockResolvedValue(true) };
      const processor = new UsageRetryProcessor(tokenSvc as unknown as TokenSvcClientService, vertexResultSvc as unknown as FlowRunVertexResultService, droppedUsage as unknown as DroppedLlmUsageService, { register: jest.fn() } as never);

      await processor.process({ data: enqueuedJobData } as unknown as Job<UsageRetryJobData>);

      // Traced (durable reject record) under the SAME key the reconciler
      // enqueued under, so a later replay dedups instead of double-billing.
      expect(droppedUsage.insertRejection).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          flowRunId: 'run-halftier',
          vertexId: 'v-halftier',
          idempotencyKey: usageIdempotencyKey('run-halftier', 'v-halftier', '170000000000000999'),
          reason: 'upstream_catalog_miss',
        }),
      );
      // Parked so the cron/belt drain filter drops it and it is never re-POSTed.
      expect(vertexResultSvc.parkEventSeq).toHaveBeenCalledWith('org-1', 'run-halftier', 'v-halftier', '170000000000000999');
      // Never billed.
      expect(vertexResultSvc.setUsageEventId).not.toHaveBeenCalled();
    });
  });
});
