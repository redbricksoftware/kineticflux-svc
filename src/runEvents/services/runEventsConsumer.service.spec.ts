import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY, RUN_EVENTS_STREAM_KEY, RunEventsConsumerService, parseEventSeqFromStreamId } from './runEventsConsumer.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';
import type { TokenUseService } from '../../token-use/services/tokenUse.service.js';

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
  const stepTraceFlush = {
    noteContent: jest.fn().mockResolvedValue(undefined),
    hasContent: jest.fn().mockResolvedValue(false),
    storeLater: jest.fn(),
  };
  const usageRetryQueue = { addBulk: jest.fn().mockResolvedValue([]) };
  const droppedUsage = { insertMany: jest.fn().mockResolvedValue(0) };
  return new RunEventsConsumerService(
    redis as unknown as Redis,
    results as unknown as FlowRunVertexResultService,
    pricingCache as unknown as PricingCacheService,
    stepTraceFlush as unknown as StepTraceFlushService,
    droppedUsage as unknown as DroppedLlmUsageService,
    usageRetryQueue as unknown as Queue,
    { count: jest.fn().mockResolvedValue(undefined) } as unknown as TokenUseService,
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

describe('RunEventsConsumerService.processEntry — the end of a run', () => {
  function make({ hasContent = true, organizationId = () => Promise.resolve<string | null>('org-1') } = {}) {
    const redis = makeRedis();
    const upsertFromEvent = jest.fn().mockResolvedValue(false);
    const cache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn(organizationId) };
    const svc = makeService(redis, { upsertFromEvent, getSnapshotCache: jest.fn().mockReturnValue(cache) });
    const { stepTraceFlush } = svc as unknown as { stepTraceFlush: { hasContent: jest.Mock; storeLater: jest.Mock } };
    stepTraceFlush.hasContent.mockResolvedValue(hasContent);
    const process = (type = 'run-finished') => svc.processEntry('5000000000000-0', ['event', JSON.stringify({ type, category: 'terminal', runId: 'r1', vertexId: 'v1', ts: '2026-05-23T21:14:32.001Z', status: 'SUCCEEDED' })]);
    return { redis, upsertFromEvent, stepTraceFlush, process };
  }

  // The store acknowledges it when the trace is there: until then it can come again. (svc-1011-01, svc-1014-01)
  it('is handed over when the run has content, and not acknowledged', async () => {
    const { redis, upsertFromEvent, stepTraceFlush, process } = make();
    await process();
    expect(upsertFromEvent).toHaveBeenCalled();
    expect(stepTraceFlush.hasContent).toHaveBeenCalledWith({ runId: 'r1', organizationId: 'org-1', entryId: '5000000000000-0' });
    expect(stepTraceFlush.storeLater).toHaveBeenCalledWith({ runId: 'r1', organizationId: 'org-1', entryId: '5000000000000-0' });
    expect(redis.xack).not.toHaveBeenCalled();
  });

  it.each([
    ['the run has no content', { hasContent: false }],
    ['the run is of no organization', { organizationId: () => Promise.resolve(null) }],
  ])('is acknowledged at once when %s', async (_name, given) => {
    const { redis, stepTraceFlush, process } = make(given);
    await process();
    expect(stepTraceFlush.storeLater).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '5000000000000-0');
  });

  /**
   * rec-3 had these acknowledged, so that a database error does not strand the entry. Then
   * nobody ever stored the trace. Now they are tried again like any failure, and after the
   * last attempt kept as a dead letter: by then the row of the run is written. (svc-1011-01)
   */
  it('comes again when its organization or its content cannot be looked up (rec-3)', async () => {
    const lag = make({ organizationId: () => Promise.reject(new Error('read-replica lag')) });
    await lag.process();
    const away = make();
    away.stepTraceFlush.hasContent.mockRejectedValue(new Error('Redis is away'));
    await away.process();
    for (const { redis, upsertFromEvent, stepTraceFlush } of [lag, away]) {
      expect(upsertFromEvent).toHaveBeenCalled();
      expect(stepTraceFlush.storeLater).not.toHaveBeenCalled();
      expect(redis.xack).not.toHaveBeenCalled();
    }
  });

  it('is not that of a step', async () => {
    const { stepTraceFlush, process } = make();
    await process('vertex-built');
    expect(stepTraceFlush.hasContent).not.toHaveBeenCalled();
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
  it('exposes meteringFailuresCounter on the service instance', () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    expect((svc as unknown as { meteringFailuresCounter: unknown }).meteringFailuresCounter).toBeDefined();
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
