/**
 * Unit tests for RunEventsConsumerService.resolveUsage wired through
 * processEntry. Verifies that:
 * - When event.usage is present, costMicros is computed locally from
 *   PricingCacheService and a job for token-svc is queued.
 * - The correct idempotencyKey = flowRunId:vertexId:eventSeq is sent.
 * What becomes of the job: usage-retry.processor.spec.ts.
 */
import type { Redis } from 'ioredis';
import type { RunEvent } from '@kineticflux/shared-dto';
import type { UsageResultInput } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import { fakeUsageQueue } from '../../../test-support/fakeUsageQueue.js';
import { RunEventsConsumerService, parseEventSeqFromStreamId } from './runEventsConsumer.service.js';

// Stream entry id is `<ms>-<seq>`. The consumer folds it into a strictly-
// monotonic eventSeq via `ms*1e5 + seq` (parseEventSeqFromStreamId, commit
// 024e198) to preserve within-ms ordering, so the expected eventSeq is derived
// from the same helper rather than hardcoded as a magic 18-digit literal.
const STREAM_ID = '1716249600123-0';
const EVENT_SEQ = parseEventSeqFromStreamId(STREAM_ID);

// ---------------------------------------------------------------------------
// Helpers / mocks
// ---------------------------------------------------------------------------
function makeRedisMock(): jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'xadd' | 'xrange' | 'hdel'>> {
  return {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
    hdel: jest.fn().mockResolvedValue(1),
  };
}

function makeResultsServiceMock() {
  const snapshotCache = {
    getComponentId: jest.fn().mockResolvedValue('anthropic.agent'),
    getFlowId: jest.fn().mockResolvedValue('flow-1'),
    getOrganizationId: jest.fn().mockResolvedValue('org-123'),
  };
  const upsertFromEvent = jest.fn<Promise<boolean>, [RunEvent, string, UsageResultInput | undefined]>().mockResolvedValue(true);
  return {
    getSnapshotCache: jest.fn().mockReturnValue(snapshotCache),
    upsertFromEvent,
    _snapshotCache: snapshotCache,
  };
}

function makePricingCacheMock() {
  return {
    lookup: jest.fn(),
  };
}

function makeStepTraceFlushMock() {
  return {
    resolveFlowId: jest.fn().mockResolvedValue(null),
    noteContent: jest.fn().mockResolvedValue(undefined),
    flushIfPresent: jest.fn().mockResolvedValue(undefined),
  };
}

function makeDroppedUsageMock() {
  return {
    insertMany: jest.fn().mockResolvedValue(0),
    insertRejection: jest.fn().mockResolvedValue(true),
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------
describe('RunEventsConsumerService — resolveUsage wiring', () => {
  let consumer: RunEventsConsumerService;
  let results: ReturnType<typeof makeResultsServiceMock>;
  let pricingCache: ReturnType<typeof makePricingCacheMock>;
  let redis: ReturnType<typeof makeRedisMock>;
  let stepTraceFlush: ReturnType<typeof makeStepTraceFlushMock>;
  let droppedUsage: ReturnType<typeof makeDroppedUsageMock>;
  let usageQueue: ReturnType<typeof fakeUsageQueue>;

  beforeEach(() => {
    redis = makeRedisMock();
    results = makeResultsServiceMock();
    pricingCache = makePricingCacheMock();
    stepTraceFlush = makeStepTraceFlushMock();
    droppedUsage = makeDroppedUsageMock();
    usageQueue = fakeUsageQueue();

    // Use Reflect to bypass NestJS DI and construct directly with our mocks.
    // Pass all 6 constructor args, in the real constructor's order, so
    // droppedUsage and usageQueue land in their own slots instead of
    // shifting into each other (see runEventsConsumer.service.spec.ts for the
    // matching convention).
    consumer = new (RunEventsConsumerService as unknown as new (redis: unknown, results: unknown, pricingCache: unknown, stepTraceFlush: unknown, droppedUsage: unknown, usageQueue: unknown) => RunEventsConsumerService)(
      redis,
      results,
      pricingCache,
      stepTraceFlush,
      droppedUsage,
      usageQueue,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  /**
   * Builds a serialized stream entry (fields array as ioredis delivers it)
   * for a vertex-built event with LLM usage.
   */
  function makeEntry(event: RunEvent): [string, string[]] {
    return [STREAM_ID, ['event', JSON.stringify(event)]];
  }

  // runner-185-01: the runner writes an event again when the connection is lost before
  // the answer. Both entries then carry the same `id`, but have a stream id of their own.
  it('bills an event that is in the stream twice under one key, and a failed one with the same sequence', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    const usage = { inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' };
    const event: RunEvent = { type: 'vertex-built', runId: 'fr-1', vertexId: 'v-abc', ts: '2026-05-21T00:00:00Z', usage: [usage, usage], category: 'terminal' };
    const send = (streamId: string, id: string) => consumer.processEntry(streamId, ['event', JSON.stringify(event), 'id', id]);
    await send('1716249600123-0', 'a7d0b6f2-0000-4000-8000-000000000001');
    await send('1716249600125-0', 'a7d0b6f2-0000-4000-8000-000000000001');
    await send('1716249600127-0', 'a7d0b6f2-0000-4000-8000-000000000002');

    const keys = usageQueue.llm.mock.calls.map(([body]) => String(body.idempotencyKey));
    expect(keys).toHaveLength(6);
    expect(keys.slice(2, 4)).toEqual(keys.slice(0, 2));
    expect(new Set(keys).size).toBe(4);

    const seq = keys[0].split(':')[2];
    expect(keys[1]).toBe(`fr-1:v-abc:${seq}:1`);
    // It is kept in a Postgres bigint, and is never the sequence of a stream entry.
    expect(BigInt(seq)).toBeLessThan(2n ** 63n);
    expect(BigInt(seq)).toBeGreaterThanOrEqual(2n ** 62n);
    // The order still comes from the stream.
    expect(results.upsertFromEvent.mock.calls.map(([, order]) => order)).toEqual(['1716249600123-0', '1716249600125-0', '1716249600127-0'].map(parseEventSeqFromStreamId));
    expect(results.upsertFromEvent.mock.calls[0][2]).toMatchObject({ billingSeq: seq });
    // The job finds the row and the key by the same number.
    expect(usageQueue.addBulk.mock.calls[0][0].map(({ data }) => data.eventSeq)).toEqual([seq, `${seq}:1`]);
  });

  it('on event.usage present, computes costMicros locally AND queues the body for token-svc', async () => {
    // 3 USD/Mtok input × 100 tokens + 15 USD/Mtok output × 200 tokens
    // = 300 micros + 3000 micros = 3300 micros
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-1',
      vertexId: 'v-abc',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(pricingCache.lookup).toHaveBeenCalledWith('claude-sonnet-4-6');
    expect(usageQueue.llm).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-123',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '200',
        idempotencyKey: `fr-1:v-abc:${EVENT_SEQ}`,
        metadata: { flowRunId: 'fr-1', flowId: 'flow-1', vertexId: 'v-abc' },
      }),
    );
    expect(results.upsertFromEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vertex-built', runId: 'fr-1' }),
      EVENT_SEQ,
      expect.objectContaining({
        costMicros: 3300n,
        usageEventId: null,
        inputTokens: 100,
        outputTokens: 200,
        providerSlug: 'anthropic',
        modelSlug: 'claude-sonnet-4-6',
      }),
    );
    // Entry must be ACKed on success
    expect(redis.xack).toHaveBeenCalledWith(expect.any(String), expect.any(String), id);
  });

  // svc-092-02: with a token-svc that hangs, each record held up every later event for 10 s.
  describe('leaves the submission to the queue', () => {
    const event = {
      type: 'vertex-built',
      runId: 'fr-1',
      vertexId: 'v-abc',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 0, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      connectorApiCalls: [0, 1].map((callSeq) => ({ connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-05-21T00:00:00Z', vertexId: 'v-abc', callSeq })),
      category: 'terminal',
    } as RunEvent;

    it('after the row is written, all records at once', async () => {
      await consumer.processEntry(...makeEntry(event));

      expect(usageQueue.addBulk).toHaveBeenCalledTimes(1);
      const jobs = usageQueue.addBulk.mock.calls[0][0];
      expect(jobs.map(({ data }) => data)).toEqual([
        expect.objectContaining({ type: 'llm', orgId: 'org-123', flowRunId: 'fr-1', vertexId: 'v-abc', eventSeq: EVENT_SEQ }),
        // A key of its own for each call, or only the first would be billed (svc-950-03).
        ...[0, 1].map((callSeq) => expect.objectContaining({ type: 'connector', orgId: 'org-123', flowRunId: 'fr-1', vertexId: 'v-abc', body: expect.objectContaining({ idempotencyKey: `fr-1:v-abc:${callSeq}` }) as unknown }) as unknown),
      ]);
      expect(jobs[0].opts).toMatchObject({ attempts: 6, backoff: { type: 'exponential', delay: 60_000 } });
      expect(jobs[0].opts).not.toHaveProperty('delay');
      expect(results.upsertFromEvent.mock.invocationCallOrder[0]).toBeLessThan(usageQueue.addBulk.mock.invocationCallOrder[0]);
      expect(usageQueue.addBulk.mock.invocationCallOrder[0]).toBeLessThan(redis.xack.mock.invocationCallOrder[0]);
    });

    it('with text that Postgres takes, so that the entry does not end in the DLQ (svc-950-02)', async () => {
      const summary = (text: string) => ({ outputSummary: { type: 'object', preview: text } });
      await consumer.processEntry(...makeEntry({ ...event, ...summary('a\0b\ud800c') } as unknown as RunEvent));
      expect(results.upsertFromEvent.mock.calls[0][0]).toMatchObject(summary('a\uFFFDb\uFFFDc'));
      expect(redis.xack).toHaveBeenCalled();
    });

    it('and does not acknowledge the entry when the queue does not take them', async () => {
      usageQueue.addBulk.mockRejectedValueOnce(new Error('OOM'));

      await consumer.processEntry(...makeEntry(event));
      expect(redis.xack).not.toHaveBeenCalled();

      await consumer.processEntry(...makeEntry(event));
      expect(redis.xack).toHaveBeenCalledTimes(1);
    });
  });

  it('on event without usage (vertex-started), passes usage=undefined to upsertFromEvent', async () => {
    const event: RunEvent = {
      type: 'vertex-started',
      runId: 'fr-1',
      vertexId: 'v-abc',
      ts: '2026-05-21T00:00:00Z',
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(pricingCache.lookup).not.toHaveBeenCalled();
    expect(usageQueue.llm).not.toHaveBeenCalled();
    // usage argument should be undefined (3rd arg)
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('on unknown model, costMicros=0, the call is counted as unpriced (web-928), and it is still submitted', async () => {
    pricingCache.lookup.mockReturnValue(null); // no pricing entry

    const event: RunEvent = {
      type: 'vertex-failed',
      runId: 'fr-2',
      vertexId: 'v-xyz',
      ts: '2026-05-21T00:00:00Z',
      error: { errorType: 'EngineError', code: null, message: 'timeout', retryable: false, userMessage: null },
      usage: [{ inputTokens: 50, outputTokens: 10, provider: 'openai', model: 'gpt-unknown' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ costMicros: 0n, unpricedCallCount: 1, usageEventId: null }));
  });

  it('counts the calls without a price among several of one step (web-928)', async () => {
    pricingCache.lookup.mockImplementation((model: string) => (model === 'known' ? { inputPerMtok: 3, outputPerMtok: 15 } : null));
    const call = (model: string) => ({ inputTokens: 100, outputTokens: 0, provider: 'openai', model });
    const [id, fields] = makeEntry({ type: 'vertex-built', runId: 'fr-1', vertexId: 'v', ts: '2026-05-21T00:00:00Z', usage: [call('known'), call('a'), call('b')], category: 'terminal' });
    await consumer.processEntry(id, fields);
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ costMicros: 300n, recordCount: 3, unpricedCallCount: 2 }));
  });

  it('multi-record vertex (RAG embed + chat): bills BOTH as distinct line items, aggregates the row, null model', async () => {
    // embed: text-embedding-3-small 0.02 USD/Mtok → 12 tok × 0.02 = 0.24 micros → round 0
    //   use a clean rate to avoid rounding noise: embed 2 micros/Mtok-equivalent
    pricingCache.lookup.mockImplementation((model: string) => {
      if (model === 'text-embedding-3-small') return { inputPerMtok: 0.02, outputPerMtok: 0 };
      if (model === 'gpt-4o') return { inputPerMtok: 2.5, outputPerMtok: 10.0 };
      return null;
    });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-rag',
      vertexId: 'v-rag',
      ts: '2026-05-21T00:00:00Z',
      usage: [
        { inputTokens: 1_000_000, outputTokens: 0, provider: 'openai', model: 'text-embedding-3-small' },
        { inputTokens: 1000, outputTokens: 500, provider: 'openai', model: 'gpt-4o' },
      ],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    // Two POSTs — one per distinct model — with per-record idempotency keys.
    expect(usageQueue.llm).toHaveBeenCalledTimes(2);
    expect(usageQueue.llm).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: 'text-embedding-3-small', idempotencyKey: `fr-rag:v-rag:${EVENT_SEQ}` }));
    expect(usageQueue.llm).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-4o', idempotencyKey: `fr-rag:v-rag:${EVENT_SEQ}:1` }));
    // Aggregate row: summed tokens, null model (no single representative), first minted event id.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(
      expect.anything(),
      EVENT_SEQ,
      expect.objectContaining({
        inputTokens: 1_001_000,
        outputTokens: 500,
        modelSlug: null,
        providerSlug: null,
        usageEventId: null,
      }),
    );
  });

  it('vertex-failed-handled WITH usage is metered to token-svc (42-F1)', async () => {
    // A vertex whose error was caught by an error-edge still records LLM usage
    // before it threw. That usage rides the vertex-failed-handled event and
    // must be forwarded to token-svc identically to vertex-failed — otherwise
    // the tokens are billed to nobody.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });

    const event: RunEvent = {
      type: 'vertex-failed-handled',
      runId: 'fr-h',
      vertexId: 'v-handled',
      ts: '2026-05-21T00:00:00Z',
      error: { errorType: 'EngineError', code: null, message: 'caught', retryable: false, userMessage: null },
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(usageQueue.llm).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-123',
        llm: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: '100',
        outputTokens: '200',
        idempotencyKey: `fr-h:v-handled:${EVENT_SEQ}`,
        metadata: { flowRunId: 'fr-h', flowId: 'flow-1', vertexId: 'v-handled' },
      }),
    );
    // costMicros = 100*3 + 200*15 = 3300 micros, with the minted event id.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-failed-handled', runId: 'fr-h' }), EVENT_SEQ, expect.objectContaining({ costMicros: 3300n, usageEventId: null }));
    expect(redis.xack).toHaveBeenCalledWith(expect.any(String), expect.any(String), id);
  });

  it('vertex-cancelled with usage is metered like any other finished step, also when it is delivered twice (D28)', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    const event: RunEvent = {
      type: 'vertex-cancelled',
      runId: 'fr-c',
      vertexId: 'v-c',
      ts: '2026-12-22T00:00:00Z',
      usage: [
        { inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' },
        { inputTokens: 10, outputTokens: 0, provider: 'openai', model: 'gpt-x' },
      ],
      connectorApiCalls: [{ connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-12-22T00:00:00Z', vertexId: 'v-c', callSeq: 0 }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);
    await consumer.processEntry(id, fields);

    const keys = usageQueue.llm.mock.calls.map(([body]) => (body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(2); // the second delivery repeats the keys, so token-svc charges once
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-cancelled' }), EVENT_SEQ, expect.objectContaining({ inputTokens: 110, outputTokens: 200 }));
    expect(usageQueue.connector.mock.calls).toEqual([
      [{ orgId: 'org-123', connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-12-22T00:00:00Z', flowRunId: 'fr-c', vertexId: 'v-c', idempotencyKey: 'fr-c:v-c:0' }],
      [expect.objectContaining({ idempotencyKey: 'fr-c:v-c:0' })],
    ]);
  });

  it('vertex-failed-handled WITHOUT usage does not call token-svc (42-F1)', async () => {
    const event: RunEvent = {
      type: 'vertex-failed-handled',
      runId: 'fr-h2',
      vertexId: 'v-handled-2',
      ts: '2026-05-21T00:00:00Z',
      error: { errorType: 'EngineError', code: null, message: 'caught', retryable: false, userMessage: null },
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(pricingCache.lookup).not.toHaveBeenCalled();
    expect(usageQueue.llm).not.toHaveBeenCalled();
    // usage argument (3rd) is undefined — no metering row.
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('STT record forwards durationSec to token-svc and costs by audio-second locally', async () => {
    // whisper-1 local rate: 100 micros/sec (audioSecondMicros). 600s → 60000 micros.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 0, outputPerMtok: 0, audioSecondMicros: 100 });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-stt',
      vertexId: 'v-stt',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 0, outputTokens: 0, provider: 'openai', model: 'whisper-1', durationSec: 600 }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(usageQueue.llm).toHaveBeenCalledWith(expect.objectContaining({ model: 'whisper-1', durationSec: '600' }));
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 60000n, modelSlug: 'whisper-1' }));
  });

  it('TTS record forwards characterCount to token-svc and costs by character locally', async () => {
    // tts-1 local rate: 15 micros/char (charMicros). 2000 chars → 30000 micros.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 0, outputPerMtok: 0, charMicros: 15 });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-tts',
      vertexId: 'v-tts',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 0, outputTokens: 0, provider: 'openai', model: 'tts-1', characterCount: 2000 }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(usageQueue.llm).toHaveBeenCalledWith(expect.objectContaining({ model: 'tts-1', characterCount: '2000' }));
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 30000n, modelSlug: 'tts-1' }));
  });

  // Task 15 — actual-served providerSource/tierKey/tierVersion forwarded from
  // the runner's LlmUsageWireDTO onto the token-svc admin usage POST body.
  it('forwards providerSource/tierKey/tierVersion for a KF_TIER record served by a failover backup', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-tier',
      vertexId: 'v-tier',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'openai', model: 'gpt5', providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(usageQueue.llm).toHaveBeenCalledWith(expect.objectContaining({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0', llm: 'openai', model: 'gpt5' }));
    // SEC-B-01 (security review, Flux B Task 21): providerSource is ALSO
    // persisted alongside modelSlug/providerSlug — the read-side masking
    // signal — using the exact same value already computed for the
    // token-svc billing POST above, so it can never drift from what was billed.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ providerSource: 'KF_TIER', modelSlug: 'gpt5', providerSlug: 'openai' }));
    // ROULETTE-2B 8c: served-tier identity is ALSO persisted, so cron/belt
    // reject-body enrichment (8b) has something to read.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }));
  });

  it('defaults providerSource to BYO and omits tierKey/tierVersion when the wire record carries none', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-byo',
      vertexId: 'v-byo',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    const body = usageQueue.llm.mock.calls[0][0];
    expect(body.providerSource).toBe('BYO');
    expect('tierKey' in body).toBe(false);
    expect('tierVersion' in body).toBe(false);
    // SEC-B-01: the defaulted 'BYO' is ALSO persisted (never masked on read).
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ providerSource: 'BYO' }));
  });
});
