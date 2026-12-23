import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_STREAM_KEY, RunEventsConsumerService } from './runEventsConsumer.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

/**
 * BUG-QA-5 — the consumer's own observability, and the failure path the bounded
 * DB waits now feed into.
 *
 * Context for anyone tempted to trim this file: the production incident was an
 * ~80 SECOND stall on a single stream entry that produced NOT ONE log line. The
 * consumer is strictly serial, so that entry held up every later event for every
 * run in the deployment; the only visible symptom was a run inspector showing a
 * finished run as an interrupted one. Both halves below — the duration record
 * and the slow-entry WARN — exist so the next such stall names itself.
 */

const SLOW_ENTRY_THRESHOLD_MS = 5_000;

function makeRedis() {
  return {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xpending: jest.fn().mockResolvedValue([]),
    // The reaper claims an entry before reprocessing it, and takes the payload
    // off the claim rather than a follow-up XRANGE.
    xclaim: jest.fn().mockResolvedValue([]),
    xrange: jest.fn().mockResolvedValue([]),
    xadd: jest.fn().mockResolvedValue('1-0'),
  };
}

function makeService(redis: ReturnType<typeof makeRedis>, results: { upsertFromEvent: jest.Mock; getSnapshotCache?: jest.Mock }) {
  const pricingCache = { lookup: jest.fn().mockReturnValue(null) };
  const tokenSvc = {
    recordUsageAdmin: jest.fn().mockResolvedValue({ id: 'uuid', replayed: false, costCents: '0', costUsd: '$0' }),
    recordConnectorUsageAdmin: jest.fn().mockResolvedValue({ id: 'connector-uuid' }),
  };
  const stepTraceFlush = { noteContent: jest.fn().mockResolvedValue(undefined), flushIfPresent: jest.fn().mockResolvedValue(undefined), resolveFlowId: jest.fn().mockResolvedValue('flow-1') };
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

/** Access the service's private Nest logger to assert on what it emitted. */
function warnSpy(svc: RunEventsConsumerService) {
  const logger = (svc as unknown as { logger: { warn: (msg: string) => void } }).logger;
  return jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
}

/**
 * Force a deterministic measured duration. `processEntry` reads the clock once
 * on entry and once in its `finally`; anything in between (Nest's own logger
 * timestamps, for instance) must not perturb the result, so every call after the
 * first returns the same end time.
 */
function stubElapsed(ms: number) {
  let first = true;
  return jest.spyOn(Date, 'now').mockImplementation(() => {
    if (first) {
      first = false;
      return 1_000_000;
    }
    return 1_000_000 + ms;
  });
}

const startedEvent = JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '2026-08-04T12:00:00.000Z' });

describe('RunEventsConsumerService — per-entry duration instrumentation', () => {
  let record: jest.SpyInstance;

  beforeEach(() => {
    record = jest.spyOn(KFMetrics.runEventEntryDuration, 'record').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('records the duration with outcome=ok and the event type on a successful entry', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn().mockResolvedValue(true) });
    stubElapsed(120);

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);

    expect(record).toHaveBeenCalledWith(120, { event_type: 'vertex-started', outcome: 'ok' });
  });

  // A slow FAILURE blocks the queue exactly as much as a slow success, and the
  // 80s incident ended in neither — it just sat there. Recording from a `finally`
  // is what makes the throwing path measurable at all.
  it('records the duration with outcome=failed when the upsert throws', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn().mockRejectedValue(new Error('db down')) });
    warnSpy(svc);
    stubElapsed(37);

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);

    expect(record).toHaveBeenCalledWith(37, { event_type: 'vertex-started', outcome: 'failed' });
  });

  it('records outcome=dropped for a content-category entry (ACKed without a DB write)', async () => {
    const redis = makeRedis();
    const upsert = jest.fn();
    const svc = makeService(redis, { upsertFromEvent: upsert });
    stubElapsed(2);

    await svc.processEntry('2000000000000-0', ['event', JSON.stringify({ type: 'vertex-content-block', category: 'content', runId: 'r1', vertexId: 'v1', ts: '', block: { type: 'text-delta', text: 'hi' } })]);

    expect(upsert).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(2, { event_type: 'vertex-content-block', outcome: 'dropped' });
  });

  it('records an unparseable entry as event_type=unknown rather than dropping the measurement', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn() });
    warnSpy(svc);
    stubElapsed(5);

    await svc.processEntry('1-0', ['event', '{not json']);

    expect(record).toHaveBeenCalledWith(5, { event_type: 'unknown', outcome: 'dropped' });
  });

  // Metrics are not allowed to be the reason an entry fails. If the instrument
  // throws, the entry must still have been ACKed and no error must escape.
  it('does not let a metrics failure break entry processing', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn().mockResolvedValue(true) });
    record.mockImplementation(() => {
      throw new Error('exporter exploded');
    });

    await expect(svc.processEntry('1714972800123-0', ['event', startedEvent])).resolves.toBeUndefined();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1714972800123-0');
  });
});

describe('RunEventsConsumerService — slow-entry WARN', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('WARNs with the entry id and duration once an entry exceeds the threshold', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn().mockResolvedValue(true) });
    const warn = warnSpy(svc);
    jest.spyOn(KFMetrics.runEventEntryDuration, 'record').mockImplementation(() => undefined);
    stubElapsed(80_000); // the observed production stall

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);

    const slow = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('slow run-event entry'));
    expect(slow).toHaveLength(1);
    // The id is the whole point — without it the operator cannot pull the
    // offending entry back out of the stream.
    expect(slow[0]).toContain('1714972800123-0');
    expect(slow[0]).toContain('durationMs=80000');
    expect(slow[0]).toContain('vertex-started');
  });

  // Negative control: the WARN has to stay quiet on the normal path, or it is
  // noise and gets muted — which is how an 80s stall goes unnoticed again.
  it('stays silent for an entry comfortably under the threshold', async () => {
    const redis = makeRedis();
    const svc = makeService(redis, { upsertFromEvent: jest.fn().mockResolvedValue(true) });
    const warn = warnSpy(svc);
    jest.spyOn(KFMetrics.runEventEntryDuration, 'record').mockImplementation(() => undefined);
    stubElapsed(SLOW_ENTRY_THRESHOLD_MS - 1);

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);

    expect(warn.mock.calls.filter((c) => String(c[0]).includes('slow run-event entry'))).toHaveLength(0);
  });
});

/**
 * The half of BUG-QA-5 that closes the loop: bounding the DB waits only helps if
 * a timed-out entry is actually retried rather than silently lost. Postgres
 * raises 57014 (`query_canceled`) on statement_timeout and 55P03
 * (`lock_not_available`) on lock_timeout; both surface as ordinary rejections
 * from `upsertFromEvent`, and the pre-existing un-ACK/reaper path must carry
 * them.
 */
describe('RunEventsConsumerService — a DB timeout is retried, not lost (BUG-QA-5)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function pgError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
  }

  it.each([
    ['57014', 'canceling statement due to statement timeout'],
    ['55P03', 'canceling statement due to lock timeout'],
  ])('leaves the entry un-ACKed when the upsert fails with %s', async (code, message) => {
    const redis = makeRedis();
    const upsert = jest.fn().mockRejectedValue(pgError(code, message));
    const svc = makeService(redis, { upsertFromEvent: upsert });
    warnSpy(svc);

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);

    expect(upsert).toHaveBeenCalled();
    // Un-ACKed = still on the pending list = the reaper will claim it. An ACK
    // here would discard the vertex's status/finishedAt permanently.
    expect(redis.xack).not.toHaveBeenCalled();
  });

  it('the reaper re-delivers the timed-out entry and ACKs once the retry succeeds', async () => {
    const redis = makeRedis();
    // Fail the first delivery with a statement timeout, succeed on the retry —
    // the realistic shape, since the timeout fires precisely when the lock was
    // held by the other writer and that writer has since committed.
    const upsert = jest.fn().mockRejectedValueOnce(pgError('57014', 'canceling statement due to statement timeout')).mockResolvedValue(true);
    const svc = makeService(redis, { upsertFromEvent: upsert });
    warnSpy(svc);
    jest.spyOn(KFMetrics.runEventEntryDuration, 'record').mockImplementation(() => undefined);

    await svc.processEntry('1714972800123-0', ['event', startedEvent]);
    expect(redis.xack).not.toHaveBeenCalled();

    // The entry is now idle on the pending list; the reaper claims and retries it.
    redis.xpending.mockResolvedValue([['1714972800123-0', 'consumer', 600_000, 1]]);
    redis.xclaim.mockResolvedValue([['1714972800123-0', ['event', startedEvent]]]);

    await svc.reaperSweep();

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1714972800123-0');
  });
});
