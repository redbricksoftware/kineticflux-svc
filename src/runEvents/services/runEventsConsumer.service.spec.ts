import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY, RUN_EVENTS_STREAM_KEY, RunEventsConsumerService, parseEventSeqFromStreamId } from './runEventsConsumer.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';

// Stub out opentelemetry so unit tests don't need a real SDK setup
jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn().mockReturnValue({
      createCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createObservableGauge: jest.fn().mockReturnValue({ addCallback: jest.fn() }),
      createUpDownCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createHistogram: jest.fn().mockReturnValue({ record: jest.fn() }),
    }),
  },
}));

function makeRedis(
  overrides: Partial<{
    xgroup: jest.Mock;
    xreadgroup: jest.Mock;
    xack: jest.Mock;
    xpending: jest.Mock;
    xclaim: jest.Mock;
    xrange: jest.Mock;
    xadd: jest.Mock;
  }> = {},
) {
  const redis = {
    xgroup: overrides.xgroup ?? jest.fn().mockResolvedValue('OK'),
    xreadgroup: overrides.xreadgroup ?? jest.fn().mockResolvedValue(null),
    xack: overrides.xack ?? jest.fn().mockResolvedValue(1),
    xpending: overrides.xpending ?? jest.fn().mockResolvedValue([]),
    // Claims nothing by default — the reaper must claim an entry before it may
    // reprocess or dead-letter it.
    xclaim: overrides.xclaim ?? jest.fn().mockResolvedValue([]),
    xrange: overrides.xrange ?? jest.fn().mockResolvedValue([]),
    xadd: overrides.xadd ?? jest.fn().mockResolvedValue('1-0'),
  };
  // deadLetter writes the DLQ record and ACKs the original in ONE MULTI/EXEC.
  // Model it by delegating each queued command to the SAME xadd/xack mocks (so
  // existing `toHaveBeenCalledWith` assertions still hold) and applying them on exec.
  (redis as unknown as { multi: jest.Mock }).multi = jest.fn(() => {
    const ops: Array<() => Promise<unknown>> = [];
    const chain = {
      xadd: (...args: unknown[]) => {
        ops.push(() => (redis.xadd as (...a: unknown[]) => Promise<unknown>)(...args));
        return chain;
      },
      xack: (...args: unknown[]) => {
        ops.push(() => (redis.xack as (...a: unknown[]) => Promise<unknown>)(...args));
        return chain;
      },
      exec: async () => {
        const out: Array<[unknown, unknown]> = [];
        for (const op of ops) out.push([null, await op()]);
        return out;
      },
    };
    return chain;
  });
  return redis;
}

function makeService(redis: ReturnType<typeof makeRedis>, results: { upsertFromEvent: jest.Mock; getSnapshotCache?: jest.Mock }) {
  const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
  const tokenSvc = {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'uuid', replayed: false, costCents: '0', costUsd: '$0' }),
    recordConnectorUsageAdmin: jest.fn().mockResolvedValue({ id: 'connector-uuid' }),
  };
  const stepTraceFlush = {
    noteContent: jest.fn().mockResolvedValue(undefined),
    flushIfPresent: jest.fn().mockResolvedValue(undefined),
    resolveFlowId: jest.fn().mockResolvedValue('flow-1'),
  };
  const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
  return new RunEventsConsumerService(
    redis as unknown as Redis,
    results as unknown as FlowRunVertexResultService,
    pricingCache as unknown as PricingCacheService,
    tokenSvc as unknown as TokenSvcClientService,
    stepTraceFlush as unknown as StepTraceFlushService,
    droppedUsage as unknown as DroppedLlmUsageService,
    usageRetryQueue as unknown as Queue,
  );
}

describe('parseEventSeqFromStreamId', () => {
  it('folds ms*1e5 + seq into a single bigint string', () => {
    expect(parseEventSeqFromStreamId('1714972800123-0')).toBe('171497280012300000');
    expect(parseEventSeqFromStreamId('1714972800123-99')).toBe('171497280012300099');
  });

  it('is strictly monotonic for same-ms entries (M11 — no within-ms collapse)', () => {
    const a = BigInt(parseEventSeqFromStreamId('100-0'));
    const b = BigInt(parseEventSeqFromStreamId('100-1'));
    expect(b).toBeGreaterThan(a);
  });

  it('keeps later-ms entries above earlier-ms entries even across seq counters', () => {
    // ms=100 seq=99999 must still be < ms=101 seq=0
    const earlier = BigInt(parseEventSeqFromStreamId('100-99999'));
    const later = BigInt(parseEventSeqFromStreamId('101-0'));
    expect(later).toBeGreaterThan(earlier);
  });

  it('handles a missing dash defensively (still scaled by the ms multiplier)', () => {
    expect(parseEventSeqFromStreamId('123')).toBe('12300000');
  });
});

describe('RunEventsConsumerService.ensureGroupExists', () => {
  it('creates the persistence group on the shared stream with $ cursor + MKSTREAM', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    await svc.ensureGroupExists();
    expect(redis.xgroup).toHaveBeenCalledWith('CREATE', RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '$', 'MKSTREAM');
  });

  it('swallows BUSYGROUP errors (idempotent)', async () => {
    const redis = makeRedis({
      xgroup: jest.fn().mockRejectedValue(new Error('BUSYGROUP Consumer Group name already exists')),
    });
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    await expect(svc.ensureGroupExists()).resolves.toBeUndefined();
  });

  it('rethrows unexpected errors', async () => {
    const redis = makeRedis({
      xgroup: jest.fn().mockRejectedValue(new Error('connection refused')),
    });
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    await expect(svc.ensureGroupExists()).rejects.toThrow('connection refused');
  });
});

describe('RunEventsConsumerService.runReadLoop NOGROUP self-heal', () => {
  it('re-creates the consumer group when XREADGROUP fails with NOGROUP', async () => {
    // First xreadgroup rejects with NOGROUP (stream/group disappeared).
    // Subsequent calls hang so the loop pauses on its 1s backoff and we can
    // assert without racing the next iteration.
    let pendingResolve: ((v: null) => void) | undefined;
    const xreadgroup = jest
      .fn()
      .mockRejectedValueOnce(new Error('NOGROUP No such key kf:run-events or consumer group vertex-results-persistence in XREADGROUP with GROUP option'))
      .mockImplementation(
        () =>
          new Promise<null>((resolve) => {
            pendingResolve = resolve;
          }),
      );
    const redis = makeRedis({ xreadgroup });
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });

    await svc.onModuleInit();
    // Flush microtasks until the catch block has finished calling
    // ensureGroupExists. The backoff setTimeout is still pending afterward.
    for (let i = 0; i < 20; i++) await Promise.resolve();

    // ensureGroupExists fires once at boot, then again from the NOGROUP catch.
    expect(redis.xgroup).toHaveBeenCalledTimes(2);
    expect(redis.xgroup).toHaveBeenNthCalledWith(2, 'CREATE', RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '$', 'MKSTREAM');

    // Release the hung xreadgroup before shutdown so the loop can exit.
    pendingResolve?.(null);
    await svc.onApplicationShutdown();
  });
});

describe('RunEventsConsumerService.processEntry — run-finished triggers StepTraceFlushService', () => {
  it('calls flushIfPresent with runId, orgId, flowId on run-finished event', async () => {
    const redis = makeRedis();
    const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue('org-1') };
    const upsert = jest.fn().mockResolvedValue(false);
    const results = { upsertFromEvent: upsert, getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) };
    const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
    const tokenSvc = { recordUsageAdmin: jest.fn() };
    const stepTraceFlush = {
      noteContent: jest.fn().mockResolvedValue(undefined),
      flushIfPresent: jest.fn().mockResolvedValue(undefined),
      resolveFlowId: jest.fn().mockResolvedValue('flow-1'),
    };
    const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      results as unknown as FlowRunVertexResultService,
      pricingCache as unknown as PricingCacheService,
      tokenSvc as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      droppedUsage as unknown as DroppedLlmUsageService,
      usageRetryQueue as unknown as Queue,
    );

    const eventJson = JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'r1', ts: '2026-05-23T21:14:32.001Z', status: 'SUCCEEDED' });
    await svc.processEntry('5000000000000-0', ['event', eventJson]);

    expect(stepTraceFlush.resolveFlowId).toHaveBeenCalledWith('org-1', 'r1');
    expect(stepTraceFlush.flushIfPresent).toHaveBeenCalledWith('r1', 'org-1', 'flow-1', '5000000000000-0');
    // The terminal ACK must still happen even if flush is a no-op
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '5000000000000-0');
  });

  /**
   * rec-3: flush trouble on run-finished is documented non-fatal so the ACK still
   * happens — but getOrganizationId and resolveFlowId used to sit OUTSIDE that
   * handling, so a DB error in either threw to processEntry's catch, SKIPPED the
   * ACK, and let the reaper eventually dead-letter the run-finished event (with the
   * flush it was protecting never performed). Both now sit under the same non-fatal
   * try/catch as the flush.
   */
  it('still ACKs a run-finished entry when getOrganizationId throws (rec-3)', async () => {
    const redis = makeRedis();
    const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockRejectedValue(new Error('read-replica lag')) };
    const results = { upsertFromEvent: jest.fn().mockResolvedValue(false), getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) };
    const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn().mockResolvedValue(undefined), resolveFlowId: jest.fn().mockResolvedValue('flow-1') };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      results as unknown as FlowRunVertexResultService,
      { lookup: jest.fn().mockReturnValue(null) } as unknown as PricingCacheService,
      { recordUsageAdmin: jest.fn() } as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      { insertMany: jest.fn().mockResolvedValue(0) } as unknown as DroppedLlmUsageService,
      { add: jest.fn().mockResolvedValue(undefined) } as unknown as Queue,
    );

    const eventJson = JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'r1', ts: '2026-05-23T21:14:32.001Z', status: 'SUCCEEDED' });
    await svc.processEntry('5000000000000-0', ['event', eventJson]);

    // The flush is skipped (org never resolved) but the entry is NOT stranded.
    expect(stepTraceFlush.flushIfPresent).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '5000000000000-0');
  });

  it('still ACKs a run-finished entry when resolveFlowId throws (rec-3)', async () => {
    const redis = makeRedis();
    const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue('org-1') };
    const results = { upsertFromEvent: jest.fn().mockResolvedValue(false), getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) };
    const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn().mockResolvedValue(undefined), resolveFlowId: jest.fn().mockRejectedValue(new Error('flow lookup down')) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      results as unknown as FlowRunVertexResultService,
      { lookup: jest.fn().mockReturnValue(null) } as unknown as PricingCacheService,
      { recordUsageAdmin: jest.fn() } as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      { insertMany: jest.fn().mockResolvedValue(0) } as unknown as DroppedLlmUsageService,
      { add: jest.fn().mockResolvedValue(undefined) } as unknown as Queue,
    );

    const eventJson = JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'r1', ts: '2026-05-23T21:14:32.001Z', status: 'SUCCEEDED' });
    await svc.processEntry('5000000000000-0', ['event', eventJson]);

    expect(stepTraceFlush.flushIfPresent).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '5000000000000-0');
  });

  it('does NOT call flushIfPresent for vertex-level events', async () => {
    const redis = makeRedis();
    const upsert = jest.fn().mockResolvedValue(true);
    const stepTraceFlush = {
      noteContent: jest.fn().mockResolvedValue(undefined),
      flushIfPresent: jest.fn(),
      resolveFlowId: jest.fn(),
    };
    const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
    const tokenSvc = { recordUsageAdmin: jest.fn() };
    const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      { upsertFromEvent: upsert } as unknown as FlowRunVertexResultService,
      pricingCache as unknown as PricingCacheService,
      tokenSvc as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      droppedUsage as unknown as DroppedLlmUsageService,
      usageRetryQueue as unknown as Queue,
    );

    const eventJson = JSON.stringify({ type: 'vertex-built', category: 'terminal', runId: 'r1', vertexId: 'v1', ts: '' });
    await svc.processEntry('1-0', ['event', eventJson]);

    expect(stepTraceFlush.flushIfPresent).not.toHaveBeenCalled();
  });

  it('flush failure does NOT prevent run-finished ACK', async () => {
    const redis = makeRedis();
    const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue('org-1') };
    const upsert = jest.fn().mockResolvedValue(false);
    const results = { upsertFromEvent: upsert, getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) };
    const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
    const tokenSvc = { recordUsageAdmin: jest.fn() };
    const stepTraceFlush = {
      noteContent: jest.fn().mockResolvedValue(undefined),
      flushIfPresent: jest.fn().mockRejectedValue(new Error('S3 down')),
      resolveFlowId: jest.fn().mockResolvedValue(null),
    };
    const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      results as unknown as FlowRunVertexResultService,
      pricingCache as unknown as PricingCacheService,
      tokenSvc as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      droppedUsage as unknown as DroppedLlmUsageService,
      usageRetryQueue as unknown as Queue,
    );

    const eventJson = JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'r1', ts: '', status: 'FAILED' });
    await svc.processEntry('6000000000000-0', ['event', eventJson]);

    // ACK must still happen even when flush throws
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '6000000000000-0');
  });
});

describe('RunEventsConsumerService.processEntry — category=content branch', () => {
  it('ACKs content events without calling upsertFromEvent (SSE fanout via shared stream)', async () => {
    const redis = makeRedis();
    const upsert = jest.fn();
    const svc = makeService(redis, { upsertFromEvent: upsert });
    const contentEvent = JSON.stringify({
      type: 'vertex-content-block',
      category: 'content',
      runId: 'r1',
      vertexId: 'v1',
      ts: '2026-05-23T21:14:32.001Z',
      block: { type: 'text-delta', text: 'hello' },
    });

    await svc.processEntry('2000000000000-0', ['event', contentEvent]);

    // Content events must NOT touch the persistence path
    expect(upsert).not.toHaveBeenCalled();
    // But must be ACKed so they don't re-enter the pending list
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '2000000000000-0');
  });

  it('notes the entry for the step trace before the ACK, and leaves it pending when that fails (svc-092-05)', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    const { noteContent } = (svc as unknown as { stepTraceFlush: { noteContent: jest.Mock } }).stepTraceFlush;
    const fields = ['event', JSON.stringify({ type: 'vertex-content-block', category: 'content', runId: 'r1', vertexId: 'v1' })];

    noteContent.mockRejectedValueOnce(new Error('OOM'));
    await svc.processEntry('2-0', fields);
    expect(redis.xack).not.toHaveBeenCalled();

    await svc.processEntry('2-0', fields);
    expect(noteContent).toHaveBeenCalledWith('r1', '2-0');
    expect(redis.xack).toHaveBeenCalledTimes(1);
  });
});

describe('RunEventsConsumerService.processEntry', () => {
  it('parses event JSON, calls upsertFromEvent with eventSeq, and ACKs on success', async () => {
    const redis = makeRedis();
    const upsert = jest.fn().mockResolvedValue(true);
    const svc = makeService(redis, { upsertFromEvent: upsert });
    const eventJson = JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '2026-05-08T12:00:00Z' });

    await svc.processEntry('1714972800123-0', ['event', eventJson]);

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-started' }), '171497280012300000', undefined);
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1714972800123-0');
  });

  it('does NOT ACK when upsertFromEvent throws (entry stays on pending list for the reaper)', async () => {
    const redis = makeRedis();
    const upsert = jest.fn().mockRejectedValue(new Error('db down'));
    const svc = makeService(redis, { upsertFromEvent: upsert });
    const eventJson = JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '' });

    await svc.processEntry('1-0', ['event', eventJson]);

    expect(upsert).toHaveBeenCalled();
    expect(redis.xack).not.toHaveBeenCalled();
  });

  it('ACKs and drops malformed entries (no event field)', async () => {
    const redis = makeRedis();
    const upsert = jest.fn();
    const svc = makeService(redis, { upsertFromEvent: upsert });
    await svc.processEntry('1-0', ['someOtherField', 'value']);
    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalled();
  });

  it('ACKs and drops entries whose event payload fails JSON.parse', async () => {
    const redis = makeRedis();
    const upsert = jest.fn();
    const svc = makeService(redis, { upsertFromEvent: upsert });
    await svc.processEntry('1-0', ['event', '{not json']);
    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalled();
  });
});

describe('RunEventsConsumerService — OTEL counters', () => {
  it('exposes meteringEventsCounter on the service instance', () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    expect((svc as unknown as { meteringEventsCounter: unknown }).meteringEventsCounter).toBeDefined();
  });

  it('exposes meteringFailuresCounter on the service instance', () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    expect((svc as unknown as { meteringFailuresCounter: unknown }).meteringFailuresCounter).toBeDefined();
  });
});

describe('RunEventsConsumerService.resolveConnectorUsage', () => {
  it('calls recordConnectorUsageAdmin for each connector api call', async () => {
    const redis = makeRedis();
    const tokenSvc = {
      recordUsageAdmin: jest.fn(),
      recordConnectorUsageAdmin: jest.fn().mockResolvedValue({ id: 'c-uuid' }),
    };
    const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
    const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn(), resolveFlowId: jest.fn() };
    const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      { upsertFromEvent: jest.fn() } as unknown as FlowRunVertexResultService,
      pricingCache as unknown as PricingCacheService,
      tokenSvc as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      droppedUsage as unknown as DroppedLlmUsageService,
      usageRetryQueue as unknown as Queue,
    );

    const calls = [{ connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-05-24T00:00:00Z', vertexId: 'v1', callSeq: 0 }];
    await (svc as unknown as { resolveConnectorUsage: (calls: unknown[], orgId: string, flowRunId: string) => Promise<void> }).resolveConnectorUsage(calls, 'org-1', 'run-1');

    expect(tokenSvc.recordConnectorUsageAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        connectorSlug: 'github',
        flowRunId: 'run-1',
        idempotencyKey: 'run-1:v1:0',
      }),
    );
  });

  it('enqueues retry when recordConnectorUsageAdmin fails', async () => {
    const redis = makeRedis();
    const tokenSvc = {
      recordUsageAdmin: jest.fn(),
      recordConnectorUsageAdmin: jest.fn().mockRejectedValue(new Error('timeout')),
    };
    const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
    const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn(), resolveFlowId: jest.fn() };
    const usageRetryQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
    const svc = new RunEventsConsumerService(
      redis as unknown as Redis,
      { upsertFromEvent: jest.fn() } as unknown as FlowRunVertexResultService,
      pricingCache as unknown as PricingCacheService,
      tokenSvc as unknown as TokenSvcClientService,
      stepTraceFlush as unknown as StepTraceFlushService,
      droppedUsage as unknown as DroppedLlmUsageService,
      usageRetryQueue as unknown as Queue,
    );

    const calls = [{ connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-05-24T00:00:00Z', vertexId: 'v1', callSeq: 0 }];
    await (svc as unknown as { resolveConnectorUsage: (calls: unknown[], orgId: string, flowRunId: string) => Promise<void> }).resolveConnectorUsage(calls, 'org-1', 'run-1');

    expect(usageRetryQueue.add).toHaveBeenCalledWith('usage-retry', expect.objectContaining({ type: 'connector', flowRunId: 'run-1' }), expect.any(Object));
  });
});

describe('RunEventsConsumerService.reaperSweep', () => {
  // Ownership, the delivery-count retry budget, and sweep-overlap live in
  // runEventsConsumer.reaper.spec.ts, which models the PEL's XCLAIM semantics.
  const REAPER_ENTRY = ['event', JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '' })];

  it('no-ops when there are no pending entries', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    await svc.reaperSweep();
    expect(redis.xclaim).not.toHaveBeenCalled();
  });

  it('claims each idle entry and retries the upsert with the claimed payload', async () => {
    const redis = makeRedis({
      xpending: jest.fn().mockResolvedValue([['1-0', 'consumer', 600_000, 1]]),
      xclaim: jest.fn().mockResolvedValue([['1-0', REAPER_ENTRY]]),
    });
    const upsert = jest.fn().mockResolvedValue(true);
    const svc = makeService(redis, { upsertFromEvent: upsert });

    await svc.reaperSweep();

    expect(redis.xclaim).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, expect.any(String), expect.any(Number), '1-0');
    expect(upsert).toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1-0');
  });

  it('dead-letters an entry whose PEL delivery count is past MAX_REAPER_RETRIES (3)', async () => {
    // deliveryCount 4 = the original XREADGROUP delivery plus three reaper claims.
    const redis = makeRedis({
      xpending: jest.fn().mockResolvedValue([['1-0', 'consumer', 600_000, 4]]),
      xclaim: jest.fn().mockResolvedValue([['1-0', REAPER_ENTRY]]),
    });
    const upsert = jest.fn().mockRejectedValue(new Error('still down'));
    const svc = makeService(redis, { upsertFromEvent: upsert });

    await svc.reaperSweep();

    // Dead-letter writes to the DLQ stream and ACKs the original — and does NOT
    // re-attempt the upsert on the way past.
    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xadd).toHaveBeenCalledWith(RUN_EVENTS_DLQ_STREAM_KEY, '*', 'event', expect.any(String), 'origStreamId', '1-0');
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1-0');
  });

  it('leaves an entry alone when the claim is lost to another consumer', async () => {
    const redis = makeRedis({
      xpending: jest.fn().mockResolvedValue([['1-0', 'consumer', 600_000, 1]]),
      xclaim: jest.fn().mockResolvedValue([]),
    });
    const upsert = jest.fn();
    const svc = makeService(redis, { upsertFromEvent: upsert });
    await svc.reaperSweep();
    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xack).not.toHaveBeenCalled();
  });
});
