/**
 * Feature-flag tests for COST_TRACKING_ENABLED.
 *
 * When the flag is false, processEntry must skip resolveUsage entirely —
 * token-svc is never called and upsertFromEvent receives usage=undefined
 * even though the event carries a usage payload.
 *
 * The flag is read at call time (not construction time) so tests can flip
 * process.env between cases without re-instantiating the consumer.
 */
import type { Redis } from 'ioredis';
import type { RunEvent } from '@kineticflux/shared-dto';
import { RunEventsConsumerService, parseEventSeqFromStreamId } from './runEventsConsumer.service.js';

// eventSeq folds the stream id `<ms>-<seq>` to `ms*1e5 + seq` (commit 024e198)
// to keep within-ms ordering; derive the expected value from the same helper.
const STREAM_ID = '1716249600000-0';
const EVENT_SEQ = parseEventSeqFromStreamId(STREAM_ID);

// ---------------------------------------------------------------------------
// Helpers / mocks  (same shape as runEventsConsumer.usage.spec.ts)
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
  const upsertFromEvent = jest.fn() as jest.Mock<Promise<boolean>, [{ type: string; runId?: string }, string, { costMicros?: bigint } | undefined]>;
  upsertFromEvent.mockResolvedValue(true);
  return {
    getSnapshotCache: jest.fn().mockReturnValue(snapshotCache),
    upsertFromEvent,
    _snapshotCache: snapshotCache,
  };
}

function makeConsumer(redis: ReturnType<typeof makeRedisMock>, results: ReturnType<typeof makeResultsServiceMock>, tokenSvcClient: { recordUsageAdmin: jest.Mock }) {
  const pricingCache = { lookup: jest.fn().mockReturnValue({ inputPerMtok: 3.0, outputPerMtok: 15.0 }) };
  return new (RunEventsConsumerService as unknown as new (redis: unknown, results: unknown, pricingCache: unknown, tokenSvc: unknown) => RunEventsConsumerService)(redis, results, pricingCache, tokenSvcClient);
}

/** A vertex-built event that carries LLM usage data. */
function makeVertexBuiltEventWithUsage(): RunEvent {
  return {
    type: 'vertex-built',
    runId: 'fr-flag-test',
    vertexId: 'v-flag-test',
    ts: '2026-05-21T10:00:00Z',
    usage: [{ inputTokens: 100, outputTokens: 200, provider: 'anthropic', model: 'claude-sonnet-4-6' }],
    category: 'terminal',
  };
}

function makeEntry(event: RunEvent): [string, string[]] {
  return [STREAM_ID, ['event', JSON.stringify(event)]];
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------
describe('COST_TRACKING_ENABLED feature flag', () => {
  let originalEnv: string | undefined;
  let redis: ReturnType<typeof makeRedisMock>;
  let results: ReturnType<typeof makeResultsServiceMock>;
  let tokenSvcClient: { recordUsageAdmin: jest.Mock };
  let consumer: RunEventsConsumerService;

  beforeAll(() => {
    originalEnv = process.env.COST_TRACKING_ENABLED;
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.COST_TRACKING_ENABLED;
    else process.env.COST_TRACKING_ENABLED = originalEnv;
  });

  beforeEach(() => {
    redis = makeRedisMock();
    results = makeResultsServiceMock();
    tokenSvcClient = {
      recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'evt-1', replayed: false, costCents: '5', costUsd: '$0.05' }),
    };
    consumer = makeConsumer(redis, results, tokenSvcClient);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('when false, skips resolveUsage and writes row with usage=undefined even when event has usage', async () => {
    process.env.COST_TRACKING_ENABLED = 'false';

    const event = makeVertexBuiltEventWithUsage();
    const [id, fields] = makeEntry(event);
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).not.toHaveBeenCalled();
    // upsertFromEvent must still be called (row still written) but with usage=undefined
    expect(results.upsertFromEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-built', runId: 'fr-flag-test' }), EVENT_SEQ, undefined);
    // Entry should still be ACKed (upsert succeeded)
    expect(redis.xack).toHaveBeenCalled();
  });

  it('when set to "FALSE" (uppercase), skips resolveUsage', async () => {
    process.env.COST_TRACKING_ENABLED = 'FALSE';

    const [id, fields] = makeEntry(makeVertexBuiltEventWithUsage());
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).not.toHaveBeenCalled();
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('when set to "0", skips resolveUsage', async () => {
    process.env.COST_TRACKING_ENABLED = '0';

    const [id, fields] = makeEntry(makeVertexBuiltEventWithUsage());
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).not.toHaveBeenCalled();
    const call = results.upsertFromEvent.mock.calls[0];
    expect(call[2]).toBeUndefined();
  });

  it('defaults to true when env var is unset — resolveUsage fires', async () => {
    delete process.env.COST_TRACKING_ENABLED;

    const [id, fields] = makeEntry(makeVertexBuiltEventWithUsage());
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalled();
    {
      const [event, , usage] = results.upsertFromEvent.mock.calls[0];
      expect(event).toMatchObject({ type: 'vertex-built' });
      expect(typeof usage?.costMicros).toBe('bigint');
    }
  });

  it('accepts "1" as truthy — resolveUsage fires', async () => {
    process.env.COST_TRACKING_ENABLED = '1';

    const [id, fields] = makeEntry(makeVertexBuiltEventWithUsage());
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalled();
    {
      const [event, , usage] = results.upsertFromEvent.mock.calls[0];
      expect(event).toMatchObject({ type: 'vertex-built' });
      expect(typeof usage?.costMicros).toBe('bigint');
    }
  });

  it('accepts "true" (explicit) — resolveUsage fires', async () => {
    process.env.COST_TRACKING_ENABLED = 'true';

    const [id, fields] = makeEntry(makeVertexBuiltEventWithUsage());
    await consumer.processEntry(id, fields);

    expect(tokenSvcClient.recordUsageAdmin).toHaveBeenCalled();
  });
});
