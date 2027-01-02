/**
 * Reaper ownership, retry budget, and sweep-overlap tests.
 *
 * The reaper used to sweep the GROUP-wide pending list with a bare XPENDING and
 * never claim anything, counting retries in a per-pod Redis hash. Three separate
 * defects fell out of that:
 *
 *   1. No ownership. Every pod saw every idle entry, so N replicas reprocessed
 *      the same entry N times concurrently — the exact production trigger named
 *      in `flowRunVertexResult.service.ts`'s SVC-BUG-032/039 docblock — and two
 *      pods could BOTH dead-letter it, writing duplicate DLQ records that a
 *      later replay would bill twice.
 *   2. Per-pod retry budget. Three pods each counted 0→3 for the same entry, so
 *      the real budget was 3 × replica count.
 *   3. The counter lived under `kf:reaper-retries:<POD_NAME ?? hostname()>`, so
 *      with POD_NAME unset (the default) every restart moved the hash to a new
 *      key and reset the count — the opposite of what the docblock promised.
 *
 * All three are now Redis's own problem: XCLAIM's `min-idle-time` is the atomic
 * ownership gate, and the PEL's built-in delivery counter is the retry budget.
 * These tests model both behaviours faithfully (see `makeFakePel`) so they fail
 * if either is dropped.
 */
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_DLQ_STREAM_KEY, RUN_EVENTS_STREAM_KEY, RunEventsConsumerService } from './runEventsConsumer.service.js';
import type { DroppedLlmUsageService } from '../../flowRunVertexResults/services/droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { StepTraceFlushService } from './stepTraceFlush.service.js';
import type { TokenUseService } from '../../token-use/services/tokenUse.service.js';

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn().mockReturnValue({
      createCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createHistogram: jest.fn().mockReturnValue({ record: jest.fn() }),
    }),
  },
}));

const EVENT_JSON = JSON.stringify({ type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '' });

interface PelEntry {
  fields: string[] | null;
  /** ms since this entry was last delivered or claimed. */
  idleMs: number;
  /** Redis's own delivery counter: 1 after the original XREADGROUP delivery. */
  deliveryCount: number;
  owner: string;
  /** False once the entry has been trimmed out of the stream itself. */
  inStream: boolean;
}

/**
 * A minimal but FAITHFUL in-memory model of one consumer group's pending-entries
 * list, sufficient to exercise the two Redis behaviours the reaper's correctness
 * now rests on:
 *
 *   - `XCLAIM key group consumer <min-idle-time> <id>` hands the entry over ONLY
 *     when its idle time is >= min-idle-time, and resets that idle time to 0 on
 *     success. That reset is what makes a second, concurrent claim of the same
 *     entry return empty — i.e. it is the atomic ownership gate.
 *   - A successful XCLAIM (no JUSTID) increments the delivery counter that
 *     XPENDING reports, which is what the reaper now reads as its retry budget.
 *
 * One `pel` map can be shared by several service instances to model several pods
 * against one Redis.
 */
function makeFakePel(pel: Map<string, PelEntry>) {
  const dlq: unknown[][] = [];
  const redis = {
    xgroup: jest.fn().mockResolvedValue('OK'),
    // Stands in for XREADGROUP's BLOCK timeout. A promise that resolves on a
    // macrotask (rather than immediately) keeps the read loop from spinning hot
    // through microtasks while a test drives the reaper, and still lets
    // onApplicationShutdown's `await this.readLoop` settle within a tick.
    xreadgroup: jest.fn(() => new Promise((resolve) => setTimeout(() => resolve(null), 1))),
    xadd: jest.fn((...args: unknown[]) => {
      dlq.push(args);
      return Promise.resolve('1-1');
    }),
    xack: jest.fn((_key: string, _group: string, id: string) => {
      pel.delete(id);
      return Promise.resolve(1);
    }),
    xrange: jest.fn((_key: string, start: string) => {
      const e = pel.get(start);
      return Promise.resolve(e && e.inStream && e.fields ? [[start, e.fields]] : []);
    }),
    xpending: jest.fn((_key: string, _group: string, _idleKw: string, idleMs: number) => Promise.resolve([...pel.entries()].filter(([, e]) => e.idleMs >= idleMs).map(([id, e]) => [id, e.owner, e.idleMs, e.deliveryCount]))),
    xclaim: jest.fn((_key: string, _group: string, consumer: string, minIdleMs: number, ...ids: string[]) => {
      const claimed: [string, string[] | null][] = [];
      for (const id of ids) {
        const e = pel.get(id);
        if (!e || e.idleMs < minIdleMs) continue;
        // Redis >= 7 evicts a PEL entry whose stream entry was trimmed away
        // instead of handing back the `[id, null]` shape older servers used.
        if (!e.inStream) {
          pel.delete(id);
          continue;
        }
        e.owner = consumer;
        e.idleMs = 0;
        e.deliveryCount += 1;
        claimed.push([id, e.fields]);
      }
      return Promise.resolve(claimed);
    }),
  };
  // deadLetter writes the DLQ record and ACKs the original in ONE MULTI/EXEC.
  // Model it faithfully by delegating each queued command to the SAME xadd/xack
  // mocks (so the existing call- and `dlq`-assertions still hold) and applying
  // them together on exec.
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
  return { redis, dlq, advanceIdle: (ms: number) => pel.forEach((e) => (e.idleMs += ms)) };
}

function pelEntry(overrides: Partial<PelEntry> = {}): PelEntry {
  return { fields: ['event', EVENT_JSON], idleMs: 600_000, deliveryCount: 1, owner: 'pod-a', inStream: true, ...overrides };
}

function makeService(redis: { xack: jest.Mock }, upsert: jest.Mock, addBulk = jest.fn().mockResolvedValue([]), getOrganizationId = jest.fn().mockResolvedValue('org-1')) {
  const snapshotCache = { getFlowId: jest.fn().mockResolvedValue('flow-1'), getOrganizationId, getComponentId: jest.fn().mockResolvedValue(null) };
  return new RunEventsConsumerService(
    redis as unknown as Redis,
    { upsertFromEvent: upsert, getSnapshotCache: jest.fn().mockReturnValue(snapshotCache) } as unknown as FlowRunVertexResultService,
    { lookup: jest.fn().mockReturnValue(null) } as unknown as PricingCacheService,
    { noteContent: jest.fn().mockResolvedValue(undefined), hasContent: jest.fn().mockResolvedValue(false), storeLater: jest.fn(), shareHealth: jest.fn() } as unknown as StepTraceFlushService,
    { insertMany: jest.fn().mockResolvedValue(0), insertRejection: jest.fn().mockResolvedValue(true) } as unknown as DroppedLlmUsageService,
    { addBulk } as unknown as Queue,
    { count: jest.fn().mockResolvedValue(undefined) } as unknown as TokenUseService,
  );
}

describe('reaperSweep — ownership (F1)', () => {
  it('claims an idle entry with XCLAIM before reprocessing it', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    const upsert = jest.fn().mockResolvedValue(true);
    const svc = makeService(redis, upsert);

    await svc.reaperSweep();

    expect(redis.xclaim).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, expect.any(String), expect.any(Number), '1-0');
    expect(upsert).toHaveBeenCalled();
  });

  it('takes the payload straight off XCLAIM — no second XRANGE round trip', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    const svc = makeService(redis, jest.fn().mockResolvedValue(true));

    await svc.reaperSweep();

    expect(redis.xrange).not.toHaveBeenCalled();
  });

  it('only ONE of two pods sweeping the same entry reprocesses it', async () => {
    // Both pods run XPENDING against the same PEL and both see the entry; the
    // loser's XCLAIM finds the idle time already reset to 0 by the winner, so
    // it matches nothing and returns empty.
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    const upsertA = jest.fn().mockResolvedValue(true);
    const upsertB = jest.fn().mockResolvedValue(true);
    const podA = makeService(redis, upsertA);
    const podB = makeService(redis, upsertB);

    await podA.reaperSweep();
    await podB.reaperSweep();

    expect(upsertA.mock.calls.length + upsertB.mock.calls.length).toBe(1);
  });

  it('only ONE of two pods dead-letters an over-budget entry (no duplicate DLQ record)', async () => {
    const pel = new Map([['1-0', pelEntry({ deliveryCount: 4 })]]);
    const { redis, dlq } = makeFakePel(pel);
    const podA = makeService(redis, jest.fn().mockRejectedValue(new Error('down')));
    const podB = makeService(redis, jest.fn().mockRejectedValue(new Error('down')));

    await podA.reaperSweep();
    await podB.reaperSweep();

    expect(dlq).toHaveLength(1);
  });

  it('skips an entry another pod claimed first without ACKing it out from under them', async () => {
    const pel = new Map([['1-0', pelEntry({ idleMs: 0 })]]); // already claimed moments ago
    const { redis } = makeFakePel(pel);
    // XPENDING is mocked to report it anyway, modelling the race where the entry
    // was idle at XPENDING time and claimed by another pod before our XCLAIM.
    redis.xpending.mockResolvedValue([['1-0', 'pod-b', 600_000, 1]]);
    const upsert = jest.fn();
    const svc = makeService(redis, upsert);

    await svc.reaperSweep();

    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xack).not.toHaveBeenCalled();
  });
});

describe('reaperSweep — retry budget comes from the PEL delivery counter (F1/F6)', () => {
  it('dead-letters on the 4th sweep — 3 reaper retries, exactly as before', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis, dlq, advanceIdle } = makeFakePel(pel);
    const svc = makeService(redis, jest.fn().mockRejectedValue(new Error('db down')));

    for (let i = 0; i < 3; i++) {
      await svc.reaperSweep();
      expect(dlq).toHaveLength(0);
      // XCLAIM reset idle to 0; the entry only becomes sweepable again after the
      // idle threshold elapses. That IS the retry interval now.
      advanceIdle(600_000);
    }
    await svc.reaperSweep();

    expect(dlq).toHaveLength(1);
    expect(redis.xadd).toHaveBeenCalledWith(RUN_EVENTS_DLQ_STREAM_KEY, '*', 'event', expect.any(String), 'origStreamId', '1-0');
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1-0');
  });

  it('keeps counting across a "pod restart" — a fresh service instance inherits the budget', async () => {
    // The old per-pod hash was keyed on POD_NAME ?? hostname() and rebuilt from
    // scratch here; the PEL counter lives in Redis, so the new instance sees it.
    const pel = new Map([['1-0', pelEntry({ deliveryCount: 3 })]]);
    const { redis, dlq } = makeFakePel(pel);
    const restarted = makeService(redis, jest.fn().mockRejectedValue(new Error('db down')));

    await restarted.reaperSweep();
    expect(dlq).toHaveLength(0); // deliveryCount 3 is still within budget

    pel.get('1-0')!.idleMs = 600_000;
    await restarted.reaperSweep();
    expect(dlq).toHaveLength(1);
  });

  it('never writes a kf:reaper-retries hash (the per-pod counter is gone)', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    const withHashOps = { ...redis, hset: jest.fn(), hget: jest.fn(), hdel: jest.fn(), expire: jest.fn() };
    const svc = makeService(withHashOps, jest.fn().mockResolvedValue(true));

    await svc.reaperSweep();

    expect(withHashOps.hset).not.toHaveBeenCalled();
    expect(withHashOps.hget).not.toHaveBeenCalled();
  });
});

describe('reaperSweep — dead-letter is atomic (rec-2)', () => {
  /**
   * deadLetter used to XADD the DLQ record and THEN best-effort `ack()` (which
   * swallows its own XACK error). A connection dropped after the XADD but before
   * the XACK therefore left a DLQ record on the stream AND the entry on the PEL,
   * so the next sweep re-claimed it (still over budget) and dead-lettered it
   * AGAIN. A manual replay re-injects a DLQ record onto the run-events stream,
   * where it earns a fresh stream id and thus a fresh usage idempotency key — so a
   * duplicate DLQ record bills the usage twice. A MULTI/EXEC applies both or
   * neither, so the dropped attempt writes nothing and the retry writes exactly
   * one record.
   */
  it('writes exactly ONE DLQ record when the first attempt is lost after the XADD', async () => {
    const pel = new Map([['1-0', pelEntry({ deliveryCount: 4 })]]);
    const dlq: unknown[][] = [];
    // The first dead-letter round-trip is dropped, shared by both code shapes: the
    // fixed path rejects `exec`; the pre-fix path (used during mutation-verify)
    // resolves the XADD then rejects the swallowed XACK.
    let dropNext = true;
    const xadd = jest.fn((...args: unknown[]) => {
      dlq.push(args);
      return Promise.resolve('9-9');
    });
    const xack = jest.fn((_key: string, _group: string, id: string) => {
      if (dropNext) {
        dropNext = false;
        return Promise.reject(new Error('xack dropped'));
      }
      pel.delete(id);
      return Promise.resolve(1);
    });
    const redis = {
      xgroup: jest.fn().mockResolvedValue('OK'),
      xreadgroup: jest.fn(() => new Promise((resolve) => setTimeout(() => resolve(null), 1))),
      xadd,
      xack,
      xrange: jest.fn().mockResolvedValue([]),
      xpending: jest.fn(() => Promise.resolve([...pel.entries()].map(([id, e]) => [id, e.owner, e.idleMs, e.deliveryCount]))),
      xclaim: jest.fn((_key: string, _group: string, _consumer: string, _minIdle: number, ...ids: string[]) => {
        const claimed: [string, string[] | null][] = [];
        for (const id of ids) {
          const e = pel.get(id);
          if (!e) continue;
          e.deliveryCount += 1;
          claimed.push([id, e.fields]);
        }
        return Promise.resolve(claimed);
      }),
      multi: jest.fn(),
    };
    redis.multi.mockImplementation(() => {
      // Faithful MULTI: a dropped round-trip rejects `exec` and applies NEITHER
      // command — there is no "XADD landed, XACK didn't" partial state.
      if (dropNext) {
        dropNext = false;
        const stub: { xadd: () => typeof stub; xack: () => typeof stub; exec: () => Promise<never> } = {
          xadd: () => stub,
          xack: () => stub,
          exec: () => Promise.reject(new Error('conn dropped')),
        };
        return stub;
      }
      const ops: Array<() => Promise<unknown>> = [];
      const chain = {
        xadd: (...a: unknown[]) => {
          ops.push(() => xadd(...a));
          return chain;
        },
        xack: (...a: unknown[]) => {
          ops.push(() => (xack as (...args: unknown[]) => Promise<unknown>)(...a));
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

    const svc = makeService(redis, jest.fn().mockRejectedValue(new Error('db down')));

    await svc.reaperSweep(); // first dead-letter attempt is dropped
    await svc.reaperSweep(); // clean retry

    expect(dlq).toHaveLength(1);
  });
});

describe('reaperSweep — trimmed entries', () => {
  it('releases a pending entry whose stream entry was trimmed away', async () => {
    // Redis >= 7 evicts it from the PEL during XCLAIM, so the sweep simply stops
    // seeing it; the assertion is that we neither reprocess nor dead-letter it.
    const pel = new Map([['1-0', pelEntry({ inStream: false })]]);
    const { redis, dlq } = makeFakePel(pel);
    const upsert = jest.fn();
    const svc = makeService(redis, upsert);

    await svc.reaperSweep();

    expect(upsert).not.toHaveBeenCalled();
    expect(dlq).toHaveLength(0);
    expect(pel.has('1-0')).toBe(false);
  });

  it('ACKs a claimed entry that came back with a null payload (Redis < 7 shape)', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    redis.xclaim.mockResolvedValue([['1-0', null]]);
    const upsert = jest.fn();
    const svc = makeService(redis, upsert);

    await svc.reaperSweep();

    expect(upsert).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '1-0');
  });
});

describe('reaper scheduling — no overlapping sweeps (F5)', () => {
  const realSetInterval = global.setInterval;

  afterEach(() => {
    global.setInterval = realSetInterval;
    jest.restoreAllMocks();
  });

  it('says at each tick whether step traces are stored here, also while a sweep is under way (svc-1014-01)', async () => {
    const { redis } = makeFakePel(new Map());
    redis.xpending.mockReturnValue(new Promise(() => undefined));
    const svc = makeService(redis, jest.fn());
    const ticker = captureTick();
    await svc.onModuleInit();
    ticker.fire();
    ticker.fire();
    expect((svc as unknown as { stepTraceFlush: { shareHealth: jest.Mock } }).stepTraceFlush.shareHealth).toHaveBeenCalledTimes(2);
  });

  /** Captures the interval callback so a tick can be fired synchronously. */
  function captureTick(): { fire: () => void } {
    let cb: (() => void) | undefined;
    global.setInterval = ((fn: () => void) => {
      cb = fn;
      return { unref: jest.fn() } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval;
    return {
      fire: () => cb?.(),
    };
  }

  it('skips a tick while the previous sweep is still in flight', async () => {
    const pel = new Map([['1-0', pelEntry()]]);
    const { redis } = makeFakePel(pel);
    let releaseSweep: (() => void) | undefined;
    redis.xpending.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSweep = () => resolve([]);
        }),
    );
    const svc = makeService(redis, jest.fn());
    const ticker = captureTick();

    await svc.onModuleInit();
    ticker.fire();
    ticker.fire();
    ticker.fire();
    await Promise.resolve();

    // Three ticks, one sweep — the latch held for the two that arrived while the
    // first was still blocked on Redis.
    expect(redis.xpending).toHaveBeenCalledTimes(1);

    releaseSweep?.();
    await svc.onApplicationShutdown();
  });

  it('runs the next tick once the in-flight sweep has settled', async () => {
    const pel = new Map<string, PelEntry>();
    const { redis } = makeFakePel(pel);
    const svc = makeService(redis, jest.fn());
    const ticker = captureTick();

    await svc.onModuleInit();
    ticker.fire();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    ticker.fire();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(redis.xpending).toHaveBeenCalledTimes(2);
    await svc.onApplicationShutdown();
  });

  it('releases the latch when a sweep throws, so the next tick still runs', async () => {
    const pel = new Map<string, PelEntry>();
    const { redis } = makeFakePel(pel);
    redis.xpending.mockRejectedValueOnce(new Error('redis down')).mockResolvedValue([]);
    const svc = makeService(redis, jest.fn());
    const ticker = captureTick();

    await svc.onModuleInit();
    ticker.fire();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    ticker.fire();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(redis.xpending).toHaveBeenCalledTimes(2);
    await svc.onApplicationShutdown();
  });

  it('shutdown awaits the in-flight sweep instead of abandoning it', async () => {
    const pel = new Map<string, PelEntry>();
    const { redis } = makeFakePel(pel);
    let releaseSweep: (() => void) | undefined;
    let sweepSettled = false;
    redis.xpending.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSweep = () => {
            sweepSettled = true;
            resolve([]);
          };
        }),
    );
    const svc = makeService(redis, jest.fn());
    const ticker = captureTick();

    await svc.onModuleInit();
    ticker.fire();
    await Promise.resolve();

    const shutdown = svc.onApplicationShutdown();
    releaseSweep?.();
    await shutdown;

    expect(sweepSettled).toBe(true);
  });

  it('a sweep already past its first entry stops claiming more once shutdown begins', async () => {
    const pel = new Map([
      ['1-0', pelEntry()],
      ['2-0', pelEntry()],
    ]);
    const { redis } = makeFakePel(pel);
    // Shutdown lands while the FIRST entry is still being processed; the second
    // entry must never be claimed. The holder breaks the chicken-and-egg between
    // the service and the upsert mock that shuts it down.
    const held: { svc?: RunEventsConsumerService } = {};
    const upsert = jest.fn().mockImplementationOnce(async () => {
      await held.svc?.onApplicationShutdown();
      return true;
    });
    const svc = makeService(redis, upsert);
    held.svc = svc;
    captureTick();
    await svc.onModuleInit();

    await svc.reaperSweep();

    expect(redis.xclaim).toHaveBeenCalledTimes(1);
  });
});

// Its row can never be written, but the provider charged for it all the same.
describe('reaperSweep — a dead-lettered event is billed and counted (svc-950-02)', () => {
  const RUN = '01900000-0000-7000-8000-000000000001';
  const event = {
    type: 'vertex-built',
    runId: RUN,
    vertexId: 'v1',
    ts: '2026-12-22T00:00:00Z',
    usage: [{ inputTokens: 1, outputTokens: 2, provider: 'anthropic', model: 'm' }],
    connectorApiCalls: [0, 1].map((callSeq) => ({ connectorSlug: 'github', method: 'GET', endpoint: '/', statusCode: 200, occurredAt: '2026-12-22T00:00:00Z', vertexId: 'v1', callSeq })),
  };
  const overBudget = (fields: string[]) => new Map([['5-7', pelEntry({ deliveryCount: 4, fields })]]);
  const keys = (addBulk: jest.Mock): string[] => (addBulk.mock.calls as Array<[Array<{ data: { body: { idempotencyKey: string } } }>]>).flatMap(([jobs]) => jobs.map((j) => j.data.body.idempotencyKey));
  const counted = jest.fn();
  const billed = (...args: Parameters<typeof makeService>): RunEventsConsumerService => Object.assign(makeService(...args), { meteringFailuresCounter: { add: counted } });
  const down = () => jest.fn().mockRejectedValue(new Error('invalid input syntax'));
  beforeEach(() => void counted.mockClear());

  it('queues what it would have billed, before it leaves the stream', async () => {
    const { redis, dlq } = makeFakePel(overBudget(['event', JSON.stringify(event)]));
    const addBulk = jest.fn().mockResolvedValue([]);
    await billed(redis, down(), addBulk).reaperSweep();

    expect(keys(addBulk)).toEqual([`${RUN}:v1:500007`, `${RUN}:v1:0`, `${RUN}:v1:1`]);
    expect(addBulk.mock.invocationCallOrder[0]).toBeLessThan(redis.xadd.mock.invocationCallOrder[0]);
    expect(dlq).toHaveLength(1);
    expect(counted).toHaveBeenCalledWith(1, { reason: 'dead_lettered', type: 'vertex-built', org_id: '' });
  });

  it('is billed under the same key when somebody puts it back from the DLQ', async () => {
    const { redis } = makeFakePel(new Map());
    const addBulk = jest.fn().mockResolvedValue([]);
    await makeService(redis, jest.fn().mockResolvedValue(true), addBulk).processEntry('900-0', ['event', JSON.stringify(event), 'origStreamId', '5-7']);
    expect(keys(addBulk)[0]).toBe(`${RUN}:v1:500007`);
  });

  it.each([
    ['the queue', () => ({ addBulk: down(), org: undefined })],
    ['the database', () => ({ addBulk: jest.fn(), org: down() })],
  ])('stays where it is while %s is away', async (_name, broken) => {
    const pel = overBudget(['event', JSON.stringify(event)]);
    const { redis, dlq } = makeFakePel(pel);
    const { addBulk, org } = broken();
    await billed(redis, down(), addBulk, org).reaperSweep();
    expect(dlq).toHaveLength(0);
    expect(pel.size).toBe(1);
    expect(counted).not.toHaveBeenCalled();
  });

  it.each([
    ['usage that nobody can read', JSON.stringify({ ...event, usage: [null], connectorApiCalls: undefined })],
    // Postgres refuses such an id each time, and the entry was tried for ever. (svc-950-06)
    ['usage of a run that has no usable id', JSON.stringify({ ...event, runId: 'r1' })],
    ['usage of a run that has no id', JSON.stringify({ ...event, runId: undefined })],
    ['null instead of an event', 'null'],
    ['a text instead of an event', '"vertex-built"'],
    ['no usage', EVENT_JSON],
    ['no JSON', '{'],
  ])('goes to the DLQ with %s', async (_name, payload) => {
    const { redis, dlq } = makeFakePel(overBudget(['event', payload]));
    const addBulk = jest.fn();
    const org = jest.fn((runId: unknown) => (runId === RUN ? Promise.resolve('org-1') : Promise.reject(new Error('invalid input syntax for type uuid'))));
    await billed(redis, down(), addBulk, org).reaperSweep();
    expect(dlq).toHaveLength(1);
    expect(addBulk).not.toHaveBeenCalled();
    expect(counted).toHaveBeenCalledWith(1, expect.objectContaining({ reason: 'dead_lettered' }));
  });
});
