/**
 * Integration tests (real Redis testcontainer) for the reaper's ownership model.
 *
 * `runEventsConsumer.reaper.spec.ts` drives a hand-rolled in-memory PEL that
 * REIMPLEMENTS what XCLAIM does — that a claim only matches an entry idle at
 * least `min-idle-time`, that a successful claim resets the idle clock, that it
 * increments the delivery counter XPENDING reports, and that Redis >= 7 evicts a
 * trimmed entry from the pending list rather than returning `[id, null]`. Every
 * one of those is load-bearing for "exactly one pod reprocesses, exactly one pod
 * dead-letters", and every one of them is an assumption about a server this
 * process does not contain. If any is wrong, the unit suite passes and
 * production double-bills.
 *
 * So this spec runs the real commands against a real Redis, with two service
 * instances standing in for two pods.
 *
 * Needs Docker. Run via `npm run test:int` (never bare jest — the `pretest:int`
 * hook builds fixtures the global setup imports).
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';

/**
 * Long enough that the gap between two sequential awaits cannot be mistaken for
 * "this entry went idle again", short enough to sleep through several times.
 */
const IDLE_MS = 50;
/** Budget of 2 keeps the dead-letter case to three sweeps. */
const MAX_RETRIES = 2;

const STREAM = `kf:int:run-events:${process.pid}`;
const GROUP = 'int-persistence';
const DLQ = `kf:int:run-events:dlq:${process.pid}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EVENT = JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '2026-08-06T00:00:00Z' });

let container: StartedTestContainer;
let redis: Redis;
type ConsumerCtor = new (...args: unknown[]) => { reaperSweep: () => Promise<void>; processEntry: (id: string, fields: string[]) => Promise<void> };
let RunEventsConsumerService: ConsumerCtor;

/**
 * jest reuses a worker process across test files, so these overrides have to be
 * put back — a later file in the same worker that imports the constants fresh
 * would otherwise pick up this suite's throwaway stream key.
 */
const OVERRIDDEN_ENV = ['RUN_EVENTS_STREAM_KEY', 'RUN_EVENTS_CONSUMER_GROUP', 'RUN_EVENTS_DLQ_STREAM_KEY', 'RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS', 'RUN_EVENTS_REAPER_MAX_RETRIES'] as const;
const savedEnv = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const k of OVERRIDDEN_ENV) savedEnv.set(k, process.env[k]);
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });

  // The stream key, group, idle threshold and retry budget are all module-level
  // constants read from env at import time, so the module must be pulled in
  // AFTER these are set — hence the dynamic import rather than a static one.
  process.env.RUN_EVENTS_STREAM_KEY = STREAM;
  process.env.RUN_EVENTS_CONSUMER_GROUP = GROUP;
  process.env.RUN_EVENTS_DLQ_STREAM_KEY = DLQ;
  process.env.RUN_EVENTS_REAPER_IDLE_THRESHOLD_MS = String(IDLE_MS);
  process.env.RUN_EVENTS_REAPER_MAX_RETRIES = String(MAX_RETRIES);
  const mod = await import('./runEventsConsumer.service.js');
  RunEventsConsumerService = mod.RunEventsConsumerService as unknown as ConsumerCtor;
}, 180_000);

afterAll(async () => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  redis?.disconnect();
  await container?.stop();
});

beforeEach(async () => {
  await redis.del(STREAM, DLQ);
  await redis.xgroup('CREATE', STREAM, GROUP, '$', 'MKSTREAM');
});

/** A consumer wearing `podName`, whose upsert behaviour the test chooses. */
function makePod(podName: string, upsert: jest.Mock, stepTraces: unknown = { noteContent: jest.fn().mockResolvedValue(undefined), hasContent: jest.fn().mockResolvedValue(false), storeLater: jest.fn(), shareHealth: jest.fn() }) {
  const prev = process.env.POD_NAME;
  process.env.POD_NAME = podName;
  const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId: jest.fn().mockResolvedValue('org-1'), getComponentId: jest.fn().mockResolvedValue(null) };
  const svc = new RunEventsConsumerService(
    redis,
    { upsertFromEvent: upsert, getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) },
    { lookup: jest.fn().mockReturnValue(null) },
    stepTraces,
    { insertMany: jest.fn().mockResolvedValue(0), insertRejection: jest.fn().mockResolvedValue(true) },
    { addBulk: jest.fn().mockResolvedValue([]) },
    { count: jest.fn().mockResolvedValue(undefined) },
  );
  if (prev === undefined) delete process.env.POD_NAME;
  else process.env.POD_NAME = prev;
  return svc;
}

/** Publish one entry and deliver it to `consumer`, leaving it un-ACKed. */
async function deliverPending(consumer: string): Promise<string> {
  const id = await redis.xadd(STREAM, '*', 'event', EVENT);
  await redis.xreadgroup('GROUP', GROUP, consumer, 'COUNT', 10, 'STREAMS', STREAM, '>');
  return id as string;
}

async function pendingCount(): Promise<number> {
  const summary = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]];
  return summary[0];
}

describe('reaperSweep against a real Redis', () => {
  it('exactly one of two pods reprocesses the same idle entry', async () => {
    await deliverPending('dead-pod');
    await sleep(IDLE_MS + 20);

    const upsertA = jest.fn().mockResolvedValue(true);
    const upsertB = jest.fn().mockResolvedValue(true);

    // Sequential, which is the HARDER case for the claim to survive: pod B runs
    // its XPENDING after pod A has already claimed, so only the idle-time reset
    // stops it. Under the old no-XCLAIM sweep both would have reprocessed.
    await makePod('pod-a', upsertA).reaperSweep();
    await makePod('pod-b', upsertB).reaperSweep();

    expect(upsertA.mock.calls.length + upsertB.mock.calls.length).toBe(1);
  });

  it('hands the claiming pod the real payload — no follow-up XRANGE', async () => {
    await deliverPending('dead-pod');
    await sleep(IDLE_MS + 20);

    const upsert = jest.fn().mockResolvedValue(true);
    await makePod('pod-a', upsert).reaperSweep();

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ type: 'vertex-started', runId: 'r1', vertexId: 'v1' }), expect.any(String), undefined);
  });

  it('ACKs the entry off the pending list when the retry succeeds', async () => {
    await deliverPending('dead-pod');
    await sleep(IDLE_MS + 20);

    await makePod('pod-a', jest.fn().mockResolvedValue(true)).reaperSweep();

    expect(await pendingCount()).toBe(0);
  });

  it('shares ONE retry budget across pods — it does not multiply by replica count', async () => {
    const id = await deliverPending('dead-pod');
    const failing = () => jest.fn().mockRejectedValue(new Error('db down'));

    // Budget is 2, and each sweep is a DIFFERENT pod. Under the old per-pod
    // hash each would have started its own count at zero and nothing would ever
    // have dead-lettered.
    for (const pod of ['pod-a', 'pod-b']) {
      await sleep(IDLE_MS + 20);
      await makePod(pod, failing()).reaperSweep();
      expect(await redis.xlen(DLQ)).toBe(0);
    }

    await sleep(IDLE_MS + 20);
    await makePod('pod-c', failing()).reaperSweep();

    expect(await redis.xlen(DLQ)).toBe(1);
    const dlqEntry = (await redis.xrange(DLQ, '-', '+'))[0];
    expect(dlqEntry[1]).toEqual(['event', EVENT, 'origStreamId', id]);
    // Dead-lettering releases the original.
    expect(await pendingCount()).toBe(0);
  });

  it('writes ONE dead-letter record even when two pods sweep an exhausted entry', async () => {
    await deliverPending('dead-pod');
    const failing = () => jest.fn().mockRejectedValue(new Error('db down'));
    for (const pod of ['pod-a', 'pod-b']) {
      await sleep(IDLE_MS + 20);
      await makePod(pod, failing()).reaperSweep();
    }

    // Both are now over budget and both will try to dead-letter.
    await sleep(IDLE_MS + 20);
    await makePod('pod-c', failing()).reaperSweep();
    await makePod('pod-d', failing()).reaperSweep();

    expect(await redis.xlen(DLQ)).toBe(1);
  });

  it('reprocesses nothing when the entry is still fresh', async () => {
    await deliverPending('live-pod');
    const upsert = jest.fn().mockResolvedValue(true);

    await makePod('pod-a', upsert).reaperSweep();

    expect(upsert).not.toHaveBeenCalled();
    expect(await pendingCount()).toBe(1);
  });

  it('releases a pending entry whose stream entry was trimmed away', async () => {
    const id = await deliverPending('dead-pod');
    await redis.xdel(STREAM, id);
    await sleep(IDLE_MS + 20);

    const upsert = jest.fn().mockResolvedValue(true);
    await makePod('pod-a', upsert).reaperSweep();

    expect(upsert).not.toHaveBeenCalled();
    expect(await redis.xlen(DLQ)).toBe(0);
    expect(await pendingCount()).toBe(0);
  });

  it('leaves a failed retry pending and re-claimable by a later sweep', async () => {
    await deliverPending('dead-pod');
    await sleep(IDLE_MS + 20);
    await makePod('pod-a', jest.fn().mockRejectedValue(new Error('db down'))).reaperSweep();

    expect(await pendingCount()).toBe(1);

    await sleep(IDLE_MS + 20);
    const recovered = jest.fn().mockResolvedValue(true);
    await makePod('pod-b', recovered).reaperSweep();

    expect(recovered).toHaveBeenCalled();
    expect(await pendingCount()).toBe(0);
  });
});

/** Entry, consumer, and how often it was delivered. */
const pendingNow = async () => ((await redis.xpending(STREAM, GROUP, '-', '+', 10)) as Array<[string, string, number, number]>).map(([id, consumer, , times]) => [id, consumer, times]);

describe('the claim on what waits in a server (svc-1014-01)', () => {
  it('is renewed without counting a delivery, so that no reaper takes it; not for what another has by now', async () => {
    const { renewClaims } = await import('./redisStreamHelpers.js');
    const mine = await deliverPending('pod-a');
    const theirs = await deliverPending('pod-b');
    const done = await deliverPending('pod-a');
    await redis.xack(STREAM, GROUP, done);
    const upsert = jest.fn().mockResolvedValue(true);
    for (let i = 0; i < 5; i++) {
      await sleep(IDLE_MS / 2);
      expect(await renewClaims(redis, STREAM, GROUP, 'pod-a', [mine, theirs, done], () => true)).toEqual([mine]);
    }
    expect(await pendingNow()).toEqual([
      [mine, 'pod-a', 1],
      [theirs, 'pod-b', 1],
    ]);
    await makePod('pod-c', upsert).reaperSweep();
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(await pendingNow()).toEqual([[mine, 'pod-a', 1]]);
  });

  it('each server learns how many others can store, and one that says nothing any more is forgotten', async () => {
    const { sayWhetherAble } = await import('./redisStreamHelpers.js');
    const key = `${STREAM}:trace-servers`;
    const say = (consumer: string, isAble: boolean) => sayWhetherAble(redis, key, consumer, isAble, 1_000);
    await redis.del(key);
    expect(await say('a', true)).toBe(0);
    expect(await say('b', true)).toBe(1);
    expect(await say('b', false)).toBe(1);
    expect(await say('a', true)).toBe(0);
    await sleep(600);
    expect(await say('c', true)).toBe(1);
    await sleep(600);
    expect(await say('b', false)).toBe(1);
    expect(await redis.zrange(key, 0, -1)).toEqual(['c']);
    await sleep(1_100);
    expect(await redis.exists(key)).toBe(0);
  });

  it('is given back at a shutdown: the next sweep has it, and it has all its attempts', async () => {
    const { giveBackClaims } = await import('./redisStreamHelpers.js');
    const id = await deliverPending('pod-a');
    expect(await giveBackClaims(redis, STREAM, GROUP, 'pod-a', IDLE_MS, [id])).toEqual([id]);
    expect(await pendingNow()).toEqual([[id, 'pod-a', 0]]);
    await makePod('pod-b', jest.fn().mockRejectedValue(new Error('down'))).reaperSweep();
    expect(await pendingNow()).toEqual([[id, 'pod-b', 1]]);
  });
});

describe('a bucket that does not answer (svc-1014-01)', () => {
  it('holds up no later entry, and the trace is stored when the entry comes again', async () => {
    const { StepTraceFlushService } = await import('./stepTraceFlush.service.js');
    let fail!: (err: Error) => void;
    const upload = jest.fn().mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    const createInternal = jest.fn((row: { destination: { key: string } }) => Promise.resolve({ ...row, destinationRef: { bucketKey: row.destination.key } }));
    const traces = new (StepTraceFlushService as unknown as new (...args: unknown[]) => InstanceType<typeof StepTraceFlushService>)(
      redis,
      redis,
      { isConfigured: () => true, upload, delete: jest.fn() },
      { findStepTraceKey: jest.fn().mockResolvedValue(null), createInternal },
      { emit: jest.fn() },
      { findOne: jest.fn().mockResolvedValue({ flowId: 'flow-1' }) },
      { getInt: jest.fn().mockResolvedValue(30) },
    );
    const upsert = jest.fn().mockResolvedValue(true);
    const pod = makePod('pod-a', upsert, traces);
    for (const event of [
      { type: 'vertex-content-block', category: 'content', runId: 'with', vertexId: 'v1', ts: 't', block: { type: 'text', text: 'x' } },
      { type: 'run-finished', category: 'terminal', runId: 'with', ts: '', status: 'SUCCEEDED' },
      { type: 'run-finished', category: 'terminal', runId: 'without', ts: '', status: 'SUCCEEDED' },
    ])
      await redis.xadd(STREAM, '*', 'event', JSON.stringify(event));
    const [[, entries]] = (await redis.xreadgroup('GROUP', GROUP, 'pod-a', 'COUNT', 10, 'STREAMS', STREAM, '>')) as Array<[string, Array<[string, string[]]>]>;

    // As the loop does it, while the bucket is silent.
    for (const [id, fields] of entries) await pod.processEntry(id, fields);
    expect(upsert).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 100 && upload.mock.calls.length === 0; i++) await sleep(10);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);

    fail(new Error('silent for too long'));
    await sleep(IDLE_MS + 20);
    expect(await pendingCount()).toBe(1);

    upload.mockImplementation(({ key }: { key: string }) => Promise.resolve({ bucket: 'b', key, region: 'r' }));
    await pod.reaperSweep();
    await traces.drain();
    expect(createInternal).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(0);
    // The content is gone, the ends of the runs stay.
    expect(await redis.xlen(STREAM)).toBe(2);
  });
});
