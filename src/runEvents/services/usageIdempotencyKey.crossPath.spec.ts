/**
 * ROULETTE-2B-FU(a) regression guard: cross-path idempotency-key equality.
 *
 * The same logical billable record must derive the SAME token-svc idempotency
 * key on every path that can submit or trace it — consumer ingress, the BullMQ
 * retry processor, the cron retry window, the 24h age-out belt, and admin
 * replay. A trace written under a key that does not match the one the record
 * was (or would have been) submitted under is invisible to token-svc's dedup,
 * so replaying it bills those tokens a second time.
 *
 * This spec drives the REAL services (not the key helper) and compares the keys
 * they actually emit, so a future hand-rolled template literal on any one path
 * fails here rather than silently double-billing in production.
 */
import type { Redis } from 'ioredis';
import { BadRequestException } from '@nestjs/common';
import type { Job } from 'bullmq';
import type { RunEvent, FlowRunVertexResult } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import { aggregateUsageTraceKey, usageIdempotencyKey } from '../../token-svc/usageIdempotencyKey.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { UsageEventRetrySchedule } from '../../flowRunVertexResults/services/usage-event-retry.schedule.js';
import { UsageRetryProcessor, type UsageRetryJobData } from '../processors/usage-retry.processor.js';
import { fakeUsageQueue } from '../../../test-support/fakeUsageQueue.js';
import { RunEventsConsumerService, parseEventSeqFromStreamId } from './runEventsConsumer.service.js';

const STREAM_ID = '1716249600123-0';
const EVENT_SEQ = parseEventSeqFromStreamId(STREAM_ID);
const RUN_ID = 'fr-1';
const VERTEX_ID = 'v-abc';
const ORG_ID = 'org-123';

const PERMANENT = (): BadRequestException => new BadRequestException('Unknown model');

/** The DroppedUsageRejectionInputs a mocked insertRejection was called with. */
const tracedArgs = (m: { mock: { calls: unknown[][] } }): Array<{ idempotencyKey: string; reason: string }> => m.mock.calls.map((c) => c[0] as { idempotencyKey: string; reason: string });

// ---------------------------------------------------------------------------
// Path 1 — consumer ingress
// ---------------------------------------------------------------------------
function makeConsumer() {
  const redis = {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
    hdel: jest.fn().mockResolvedValue(1),
  } as unknown as Redis;
  const results = {
    getSnapshotCache: jest.fn().mockReturnValue({
      getComponentId: jest.fn().mockResolvedValue('anthropic.agent'),
      getFlowId: jest.fn().mockResolvedValue('flow-1'),
      getOrganizationId: jest.fn().mockResolvedValue(ORG_ID),
    }),
    upsertFromEvent: jest.fn().mockResolvedValue(true),
  };
  const pricingCache = { lookup: jest.fn().mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 }) };
  const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), hasContent: jest.fn().mockResolvedValue(false), storeLater: jest.fn() };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0), insertRejection: jest.fn().mockResolvedValue(true) };
  const usageQueue = fakeUsageQueue();
  const consumer = new (RunEventsConsumerService as unknown as new (...args: unknown[]) => RunEventsConsumerService)(redis, results, pricingCache, stepTraceFlush, droppedUsage, usageQueue, { count: jest.fn().mockResolvedValue(undefined) });
  return { consumer, usageQueue };
}

function usageEvent(records: Array<{ provider: string; model: string }>): RunEvent {
  return {
    type: 'vertex-built',
    runId: RUN_ID,
    vertexId: VERTEX_ID,
    ts: '2026-05-21T00:00:00Z',
    category: 'terminal',
    usage: records.map((r) => ({ inputTokens: 100, outputTokens: 200, provider: r.provider, model: r.model })),
  } as unknown as RunEvent;
}

/** Every idempotencyKey the ingress path queued, in record order. */
async function ingressKeys(records: Array<{ provider: string; model: string }>): Promise<string[]> {
  const { consumer, usageQueue } = makeConsumer();
  await consumer.processEntry(STREAM_ID, ['event', JSON.stringify(usageEvent(records))]);
  return usageQueue.llm.mock.calls.map(([body]) => String(body.idempotencyKey));
}

// ---------------------------------------------------------------------------
// Path 2 — BullMQ retry processor (fallback derivation: no key on the body)
// ---------------------------------------------------------------------------
async function processorTracedKey(eventSeqTokenValue: string): Promise<string> {
  const tokenSvc = { recordUsageAdmin: jest.fn().mockRejectedValue(PERMANENT()) };
  const vertexResultSvc = { setUsageEventId: jest.fn().mockResolvedValue(undefined), parkEventSeq: jest.fn().mockResolvedValue(undefined) };
  const droppedUsage = { insertRejection: jest.fn().mockResolvedValue(true) };
  const processor = new UsageRetryProcessor(
    tokenSvc as unknown as TokenSvcClientService,
    vertexResultSvc as unknown as FlowRunVertexResultService,
    droppedUsage as unknown as DroppedLlmUsageService,
    { register: jest.fn() } as never,
    {} as unknown as UsageMetersService,
  );
  // A body with NO idempotencyKey forces the fallback derivation — the branch
  // that has to agree with ingress on its own.
  const data: UsageRetryJobData = {
    type: 'llm',
    orgId: ORG_ID,
    flowRunId: RUN_ID,
    vertexId: VERTEX_ID,
    eventSeq: eventSeqTokenValue,
    body: { orgId: ORG_ID, llm: 'anthropic', model: 'claude-sonnet-4-6', inputTokens: '100', outputTokens: '200', occurredAt: '2026-05-21T00:00:00Z' } as UsageRecord,
  };
  await processor.process({ data } as unknown as Job<UsageRetryJobData>);
  return tracedArgs(droppedUsage.insertRejection)[0].idempotencyKey;
}

// ---------------------------------------------------------------------------
// Paths 3 & 4 — cron retry window + 24h age-out belt
// ---------------------------------------------------------------------------
function retryRow(overrides: Record<string, unknown> = {}) {
  return {
    flowRunVertexResultId: 'result-1',
    organizationId: ORG_ID,
    flowRunId: RUN_ID,
    vertexId: VERTEX_ID,
    inputTokens: '100',
    outputTokens: '200',
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource: 'BYO',
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: new Date('2026-05-21T00:00:00Z'),
    createdAt: new Date('2026-05-21T00:00:00Z'),
    appliedEventSeqs: [EVENT_SEQ],
    parkedEventSeqs: [],
    // One record per applied seq ⇒ per-record replayable (ROULETTE-2B-FU(e)).
    recordCount: 1,
    ...overrides,
  };
}

async function scheduleTraces(retryRows: unknown[], agedRows: unknown[]): Promise<Array<{ idempotencyKey: string; reason: string }>> {
  const repo = {
    query: jest.fn().mockResolvedValueOnce(retryRows).mockResolvedValueOnce(agedRows),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  } as unknown as Repository<FlowRunVertexResult>;
  const tokenSvc = { recordUsageAdmin: jest.fn().mockRejectedValue(PERMANENT()) } as unknown as TokenSvcClientService;
  const droppedUsage = { insertRejection: jest.fn().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) };
  const vertexResults = { parkEventSeq: jest.fn().mockResolvedValue(undefined) };
  const sched = new UsageEventRetrySchedule(repo, tokenSvc, droppedUsage as unknown as DroppedLlmUsageService, vertexResults as unknown as FlowRunVertexResultService);
  await sched.sweep();
  return tracedArgs(droppedUsage.insertRejection);
}

describe('idempotency-key equality across every submit/trace path', () => {
  describe('single-record vertex (the common case)', () => {
    const EXPECTED = usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ);

    it('ingress, processor fallback, cron retry window and age-out belt all derive the same key', async () => {
      const [ingress] = await ingressKeys([{ provider: 'anthropic', model: 'claude-sonnet-4-6' }]);
      const processor = await processorTracedKey(EVENT_SEQ);
      const [cron] = await scheduleTraces([retryRow()], []);
      const [belt] = await scheduleTraces([], [retryRow()]);

      expect(ingress).toBe(EXPECTED);
      expect(processor).toBe(EXPECTED);
      expect(cron.idempotencyKey).toBe(EXPECTED);
      expect(belt.idempotencyKey).toBe(EXPECTED);
      // A row the belt CAN faithfully reconstruct stays plain 'retry_age_out'.
      expect(belt.reason).toBe('retry_age_out');
    });
  });

  describe('multi-record vertex (e.g. RAG: an embed call then a chat call)', () => {
    const RECORDS = [
      { provider: 'openai', model: 'text-embedding-3-small' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ];

    it('ingress traces one key per record, record 0 keeping the legacy 3-segment shape', async () => {
      expect(await ingressKeys(RECORDS)).toEqual([usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ, 0), usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ, 1)]);
    });

    it('the processor fallback reproduces the ingress key for a record >=1 from its compound eventSeq', async () => {
      expect(await processorTracedKey(`${EVENT_SEQ}:1`)).toBe(usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ, 1));
    });

    it('the belt does NOT claim record 0s key for an aggregate row it cannot decompose', async () => {
      // recordCount (2) exceeds the row's single applied seq — the tokens are a
      // SUM across distinct billable calls, so there is no per-record submission
      // to reconstruct. aggregateUsageResults also nulls modelSlug/providerSlug.
      const [trace] = await scheduleTraces([], [retryRow({ modelSlug: null, providerSlug: null, recordCount: RECORDS.length })]);

      expect(trace.idempotencyKey).toBe(aggregateUsageTraceKey(RUN_ID, VERTEX_ID, EVENT_SEQ));
      expect(trace.reason).toBe('retry_age_out_unreplayable');
      // The double-bill this closes: replaying BOTH the aggregate trace and a
      // surviving per-record trace would bill the overlapping tokens twice.
      for (const recordIndex of [0, 1]) {
        expect(trace.idempotencyKey).not.toBe(usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ, recordIndex));
      }
    });

    it('the cron retry window never live-POSTs an aggregate row (it cannot re-price summed cross-model tokens)', async () => {
      const traces = await scheduleTraces([retryRow({ modelSlug: null, providerSlug: null, recordCount: RECORDS.length })], []);
      expect(traces).toEqual([]);
    });
  });

  describe('replay of an already-applied record', () => {
    it('forwards the exact key the record was submitted under, so token-svc dedups instead of double-billing', async () => {
      const { DroppedLlmUsageService: Svc } = await import('../../flowRunVertexResults/services/droppedLlmUsage.service.js');
      const appliedKey = usageIdempotencyKey(RUN_ID, VERTEX_ID, EVENT_SEQ);
      const record = {
        id: 'drop-1',
        organizationId: ORG_ID,
        flowRunId: RUN_ID,
        source: 'TOKEN_SVC_REJECT',
        resolvedAt: null,
        submissionBody: { orgId: ORG_ID, llm: 'anthropic', model: 'claude-sonnet-4-6', inputTokens: '100', outputTokens: '200', occurredAt: '2026-05-21T00:00:00Z', idempotencyKey: appliedKey, payer: { source: 'PLATFORM' } },
      };
      const recordUsageAdmin = jest.fn().mockResolvedValue({ id: 'evt-dedup', replayed: true, costCents: '0', costUsd: '$0.00' });
      const repo = { findOne: jest.fn().mockResolvedValue(record), update: jest.fn().mockResolvedValue({ affected: 1 }) };
      const svc = new (Svc as unknown as new (...args: unknown[]) => InstanceType<typeof Svc>)(repo, {}, {}, { emit: jest.fn() }, { recordUsageAdmin });

      await svc.replayRejection('drop-1');

      // Same key the ingress path used ⇒ token-svc returns its existing event
      // (replayed: true) rather than minting a second billable line item.
      expect(recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: appliedKey }));
    });
  });
});
