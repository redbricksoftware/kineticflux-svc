/**
 * Unit tests for RunEventsConsumerService.resolveUsage wired through
 * processEntry. Verifies that:
 * - When event.usage is present, costMicros is computed locally from
 *   PricingCacheService and a POST is fired to token-svc admin endpoint.
 * - On token-svc 5xx, the row is still written with usageEventId=null but
 *   costMicros is still populated (best-effort, retry by Task 9 cron).
 * - The correct idempotencyKey = flowRunId:vertexId:eventSeq is sent.
 */
import type { Redis } from 'ioredis';
import { BadGatewayException, BadRequestException, HttpException, HttpStatus, InternalServerErrorException } from '@nestjs/common';
import type { RunEvent } from '@kineticflux/shared-dto';
import type { UsageResultInput } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { RecordUsageAdminResponse } from '../../token-svc/services/token-svc-client.service.js';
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

function makeTokenSvcMock() {
  return {
    recordUsageAdmin: jest.fn<Promise<RecordUsageAdminResponse>, [Record<string, unknown>]>(),
  };
}

// svc-30-F6: the consumer has 6 constructor args; the previous makeConsumer only
// passed 4 (omitting stepTraceFlush and usageRetryQueue).  On a token-svc 5xx
// the consumer calls enqueueRetry → this.usageRetryQueue.add.  With usageRetryQueue
// undefined, add() throws inside enqueueRetry's own try/catch → the test could
// never assert the retry was enqueued (the enqueue silently no-op'd).
function makeStepTraceFlushMock() {
  return {
    resolveFlowId: jest.fn().mockResolvedValue(null),
    noteContent: jest.fn().mockResolvedValue(undefined),
    flushIfPresent: jest.fn().mockResolvedValue(undefined),
  };
}

function makeUsageRetryQueueMock() {
  return {
    add: jest.fn().mockResolvedValue(undefined),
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
  let tokenSvcClient: ReturnType<typeof makeTokenSvcMock>;
  let redis: ReturnType<typeof makeRedisMock>;
  let stepTraceFlush: ReturnType<typeof makeStepTraceFlushMock>;
  let droppedUsage: ReturnType<typeof makeDroppedUsageMock>;
  let usageRetryQueue: ReturnType<typeof makeUsageRetryQueueMock>;

  beforeEach(() => {
    redis = makeRedisMock();
    results = makeResultsServiceMock();
    pricingCache = makePricingCacheMock();
    tokenSvcClient = makeTokenSvcMock();
    stepTraceFlush = makeStepTraceFlushMock();
    droppedUsage = makeDroppedUsageMock();
    usageRetryQueue = makeUsageRetryQueueMock();

    // Use Reflect to bypass NestJS DI and construct directly with our mocks.
    // Pass all 7 constructor args, in the real constructor's order, so
    // droppedUsage and usageRetryQueue land in their own slots instead of
    // shifting into each other (see runEventsConsumer.service.spec.ts for the
    // matching convention).
    consumer = new (RunEventsConsumerService as unknown as new (redis: unknown, results: unknown, pricingCache: unknown, tokenSvc: unknown, stepTraceFlush: unknown, droppedUsage: unknown, usageRetryQueue: unknown) => RunEventsConsumerService)(
      redis,
      results,
      pricingCache,
      tokenSvcClient,
      stepTraceFlush,
      droppedUsage,
      usageRetryQueue,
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
    tokenSvcClient.recordUsageAdmin.mockRejectedValue(new BadGatewayException('down'));
    const usage = { inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' };
    const event: RunEvent = { type: 'vertex-built', runId: 'fr-1', vertexId: 'v-abc', ts: '2026-05-21T00:00:00Z', usage: [usage, usage], category: 'terminal' };
    const send = (streamId: string, id: string) => consumer.processEntry(streamId, ['event', JSON.stringify(event), 'id', id]);
    await send('1716249600123-0', 'a7d0b6f2-0000-4000-8000-000000000001');
    await send('1716249600125-0', 'a7d0b6f2-0000-4000-8000-000000000001');
    await send('1716249600127-0', 'a7d0b6f2-0000-4000-8000-000000000002');

    const keys = tokenSvcClient.recordUsageAdmin.mock.calls.map(([body]) => String(body.idempotencyKey));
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
    // The retry job finds the row and the key by the same number.
    expect((usageRetryQueue.add.mock.calls as unknown[][])[0][1]).toMatchObject({ eventSeq: seq });
  });

  it('on event.usage present, computes costMicros locally AND POSTs to token-svc admin', async () => {
    // 3 USD/Mtok input × 100 tokens + 15 USD/Mtok output × 200 tokens
    // = 300 micros + 3000 micros = 3300 micros
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    // `creditHoldStatus: null` throughout this file is the truthful value, not
    // filler: flow-run LLM usage takes no credit hold, so it never names a
    // `creditReservationId` and token-svc has no verdict to report.
    const mockResp: RecordUsageAdminResponse = { id: 'evt-1', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null };
    tokenSvcClient.recordUsageAdmin.mockResolvedValue(mockResp);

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
    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledWith(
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
        usageEventId: 'evt-1',
        inputTokens: 100,
        outputTokens: 200,
        providerSlug: 'anthropic',
        modelSlug: 'claude-sonnet-4-6',
      }),
    );
    // Entry must be ACKed on success
    expect(redis.xack).toHaveBeenCalledWith(expect.any(String), expect.any(String), id);
  });

  it('on token-svc 5xx, writes row with usageEventId=null but costMicros still populated', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockRejectedValue(new Error('boom'));

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-1',
      vertexId: 'v-abc',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 0, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    // costMicros = 100 * 3 + 0 * 15 = 300
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 300n, usageEventId: null }));
    // Entry should still ACK (upsert succeeded, only token-svc failed)
    expect(redis.xack).toHaveBeenCalled();
    // svc-30-F6: the retry MUST be enqueued so billing recovery can happen later.
    // Previously usageRetryQueue was missing from the constructor → add() threw
    // inside enqueueRetry's catch → retry silently never happened.
    expect(usageRetryQueue.add).toHaveBeenCalledWith(
      'usage-retry',
      expect.objectContaining({
        type: 'llm',
        flowRunId: 'fr-1',
        vertexId: 'v-abc',
        eventSeq: String(EVENT_SEQ),
      }),
      expect.any(Object),
    );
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
    expect(tokenSvcClient.recordUsageAdmin).not.toHaveBeenCalled();
    // usage argument should be undefined (3rd arg)
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('on unknown model, costMicros=0 and usageEventId is still attempted', async () => {
    pricingCache.lookup.mockReturnValue(null); // no pricing entry
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-2', replayed: false, costCents: '0', costUsd: '$0', creditHoldStatus: null });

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

    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ costMicros: 0n, usageEventId: 'evt-2' }));
  });

  it('multi-record vertex (RAG embed + chat): bills BOTH as distinct line items, aggregates the row, null model', async () => {
    // embed: text-embedding-3-small 0.02 USD/Mtok → 12 tok × 0.02 = 0.24 micros → round 0
    //   use a clean rate to avoid rounding noise: embed 2 micros/Mtok-equivalent
    pricingCache.lookup.mockImplementation((model: string) => {
      if (model === 'text-embedding-3-small') return { inputPerMtok: 0.02, outputPerMtok: 0 };
      if (model === 'gpt-4o') return { inputPerMtok: 2.5, outputPerMtok: 10.0 };
      return null;
    });
    tokenSvcClient.recordUsageAdmin
      .mockResolvedValueOnce({ id: 'evt-embed', replayed: false, costCents: '0', costUsd: '$0', creditHoldStatus: null })
      .mockResolvedValueOnce({ id: 'evt-chat', replayed: false, costCents: '1', costUsd: '$0.01', creditHoldStatus: null });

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
    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledTimes(2);
    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: 'text-embedding-3-small', idempotencyKey: `fr-rag:v-rag:${EVENT_SEQ}` }));
    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-4o', idempotencyKey: `fr-rag:v-rag:${EVENT_SEQ}:1` }));
    // Aggregate row: summed tokens, null model (no single representative), first minted event id.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(
      expect.anything(),
      EVENT_SEQ,
      expect.objectContaining({
        inputTokens: 1_001_000,
        outputTokens: 500,
        modelSlug: null,
        providerSlug: null,
        usageEventId: 'evt-embed',
      }),
    );
  });

  it('vertex-failed-handled WITH usage is metered to token-svc (42-F1)', async () => {
    // A vertex whose error was caught by an error-edge still records LLM usage
    // before it threw. That usage rides the vertex-failed-handled event and
    // must be forwarded to token-svc identically to vertex-failed — otherwise
    // the tokens are billed to nobody.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-handled', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null });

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

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledWith(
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
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-failed-handled', runId: 'fr-h' }), EVENT_SEQ, expect.objectContaining({ costMicros: 3300n, usageEventId: 'evt-handled' }));
    expect(redis.xack).toHaveBeenCalledWith(expect.any(String), expect.any(String), id);
  });

  it('vertex-cancelled with usage is metered like any other finished step, also when it is delivered twice (D28)', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-c', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null });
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
    const connector = jest.spyOn(consumer, 'resolveConnectorUsage').mockResolvedValue(undefined);
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);
    await consumer.processEntry(id, fields);

    const keys = tokenSvcClient.recordUsageAdmin.mock.calls.map(([body]) => (body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(2); // the second delivery repeats the keys, so token-svc charges once
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-cancelled' }), EVENT_SEQ, expect.objectContaining({ inputTokens: 110, outputTokens: 200 }));
    expect(connector).toHaveBeenCalledWith(event.connectorApiCalls, 'org-123', 'fr-c');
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
    expect(tokenSvcClient.recordUsageAdmin).not.toHaveBeenCalled();
    // usage argument (3rd) is undefined — no metering row.
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('STT record forwards durationSec to token-svc and costs by audio-second locally', async () => {
    // whisper-1 local rate: 100 micros/sec (audioSecondMicros). 600s → 60000 micros.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 0, outputPerMtok: 0, audioSecondMicros: 100 });
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-stt', replayed: false, costCents: '6', costUsd: '$0.06', creditHoldStatus: null });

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

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ model: 'whisper-1', durationSec: '600' }));
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 60000n, modelSlug: 'whisper-1' }));
  });

  it('TTS record forwards characterCount to token-svc and costs by character locally', async () => {
    // tts-1 local rate: 15 micros/char (charMicros). 2000 chars → 30000 micros.
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 0, outputPerMtok: 0, charMicros: 15 });
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-tts', replayed: false, costCents: '3', costUsd: '$0.03', creditHoldStatus: null });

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

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ model: 'tts-1', characterCount: '2000' }));
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 30000n, modelSlug: 'tts-1' }));
  });

  // Task 15 — actual-served providerSource/tierKey/tierVersion forwarded from
  // the runner's LlmUsageWireDTO onto the token-svc admin usage POST body.
  it('forwards providerSource/tierKey/tierVersion for a KF_TIER record served by a failover backup', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-tier', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null });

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

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0', llm: 'openai', model: 'gpt5' }));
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
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-byo', replayed: false, costCents: '5', costUsd: '$0.05', creditHoldStatus: null });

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

    const body = tokenSvcClient.recordUsageAdmin.mock.calls[0][0];
    expect(body.providerSource).toBe('BYO');
    expect('tierKey' in body).toBe(false);
    expect('tierVersion' in body).toBe(false);
    // SEC-B-01: the defaulted 'BYO' is ALSO persisted (never masked on read).
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ providerSource: 'BYO' }));
  });

  it('on token-svc PERMANENT 4xx (uncatalogued model), persists a reject record and does NOT enqueue a retry', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockRejectedValue(new BadRequestException("Unknown model 'openai/gpt-uncatalogued'"));

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-perm',
      vertexId: 'v-perm',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'openai', model: 'gpt-uncatalogued' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-123',
        flowRunId: 'fr-perm',
        vertexId: 'v-perm',
        idempotencyKey: `fr-perm:v-perm:${EVENT_SEQ}`,
        reason: 'upstream_catalog_miss',
        submissionBody: expect.objectContaining({ llm: 'openai', model: 'gpt-uncatalogued' }) as unknown,
      }),
    );
    // The bug: the old code ALWAYS enqueued a retry. It must NOT here.
    expect(usageRetryQueue.add).not.toHaveBeenCalled();
    // Row still written with usageEventId null, cost still computed.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ usageEventId: null }));
    expect(redis.xack).toHaveBeenCalled();
  });

  it('on token-svc TRANSIENT 5xx, keeps the existing retry path and does NOT persist a reject record', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockRejectedValue(new InternalServerErrorException());

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-trans',
      vertexId: 'v-trans',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(usageRetryQueue.add).toHaveBeenCalled();
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
  });

  it('on token-svc PERMANENT 4xx where the reject-record persist ALSO fails, does not throw, still writes the row (usageEventId null, re-sweepable), and does NOT fall back to enqueueing a retry', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    tokenSvcClient.recordUsageAdmin.mockRejectedValue(new BadRequestException("Unknown model 'openai/gpt-uncatalogued'"));
    droppedUsage.insertRejection.mockRejectedValueOnce(new Error('db unavailable'));

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-double',
      vertexId: 'v-double',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'openai', model: 'gpt-uncatalogued' }],
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);

    await expect(consumer.processEntry(id, fields)).resolves.toBeUndefined();

    expect(droppedUsage.insertRejection).toHaveBeenCalled();
    // Row still written — usageEventId null means it's re-sweepable — the
    // event is not silently lost just because the reject-record persist failed.
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ usageEventId: null }));
    // A permanent classification must never fall back to the retry lane,
    // even when persisting the reject record itself fails.
    expect(usageRetryQueue.add).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalled();
  });

  it('on retryable 4xx/5xx shapes (429 rate-limit, 502 bad gateway), enqueues a retry and does NOT persist a reject record', async () => {
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });

    tokenSvcClient.recordUsageAdmin.mockRejectedValueOnce(new HttpException('rate limited', HttpStatus.TOO_MANY_REQUESTS));
    const event429: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-429',
      vertexId: 'v-429',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id429, fields429] = makeEntry(event429);
    await consumer.processEntry(id429, fields429);

    expect(usageRetryQueue.add).toHaveBeenCalledTimes(1);
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();

    // Token-svc client's fromUpstream() maps anything it doesn't recognize
    // as a specific 4xx to BadGatewayException — must stay retryable too.
    tokenSvcClient.recordUsageAdmin.mockRejectedValueOnce(new BadGatewayException('upstream unavailable'));
    const event502: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-502',
      vertexId: 'v-502',
      ts: '2026-05-21T00:00:00Z',
      usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      category: 'terminal',
    };
    const [id502, fields502] = makeEntry(event502);
    await consumer.processEntry(id502, fields502);

    expect(usageRetryQueue.add).toHaveBeenCalledTimes(2);
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
  });
});
