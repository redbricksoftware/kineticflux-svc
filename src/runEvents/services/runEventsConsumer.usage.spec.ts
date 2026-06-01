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
function makeRedisMock(): jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'xadd' | 'xrange'>> {
  return {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
  };
}

function makeResultsServiceMock() {
  const snapshotCache = {
    getComponentId: jest.fn().mockResolvedValue('anthropic.agent'),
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
    recordUsageAdmin: jest.fn(),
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

  beforeEach(() => {
    redis = makeRedisMock();
    results = makeResultsServiceMock();
    pricingCache = makePricingCacheMock();
    tokenSvcClient = makeTokenSvcMock();

    // Use Reflect to bypass NestJS DI and construct directly with our mocks.
    consumer = new (RunEventsConsumerService as unknown as new (redis: unknown, results: unknown, pricingCache: unknown, tokenSvc: unknown) => RunEventsConsumerService)(redis, results, pricingCache, tokenSvcClient);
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

  it('on event.usage present, computes costMicros locally AND POSTs to token-svc admin', async () => {
    // 3 USD/Mtok input × 100 tokens + 15 USD/Mtok output × 200 tokens
    // = 300 micros + 3000 micros = 3300 micros
    pricingCache.lookup.mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    const mockResp: RecordUsageAdminResponse = { id: 'evt-1', replayed: false, costCents: '5', costUsd: '$0.05' };
    tokenSvcClient.recordUsageAdmin.mockResolvedValue(mockResp);

    const event: RunEvent = {
      type: 'vertex-built',
      runId: 'fr-1',
      vertexId: 'v-abc',
      ts: '2026-05-21T00:00:00Z',
      usage: { inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' },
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
        metadata: { flowRunId: 'fr-1', vertexId: 'v-abc' },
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
      usage: { inputTokens: 100, outputTokens: 0, provider: 'anthropic', model: 'claude-sonnet-4-6' },
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    // costMicros = 100 * 3 + 0 * 15 = 300
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), EVENT_SEQ, expect.objectContaining({ costMicros: 300n, usageEventId: null }));
    // Entry should still ACK (upsert succeeded, only token-svc failed)
    expect(redis.xack).toHaveBeenCalled();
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
    tokenSvcClient.recordUsageAdmin.mockResolvedValue({ id: 'evt-2', replayed: false, costCents: '0', costUsd: '$0' });

    const event: RunEvent = {
      type: 'vertex-failed',
      runId: 'fr-2',
      vertexId: 'v-xyz',
      ts: '2026-05-21T00:00:00Z',
      error: { errorType: 'EngineError', code: null, message: 'timeout', retryable: false, userMessage: null },
      usage: { inputTokens: 50, outputTokens: 10, provider: 'openai', model: 'gpt-unknown' },
      category: 'terminal',
    };
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ costMicros: 0n, usageEventId: 'evt-2' }));
  });
});
