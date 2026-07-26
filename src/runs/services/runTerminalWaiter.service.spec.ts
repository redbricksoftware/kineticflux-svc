import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository, SelectQueryBuilder } from 'typeorm';
import type { Redis } from 'ioredis';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events/keys';
import { RUN_SUBSCRIBE_REDIS_FACTORY } from '../redis/runSubscribe.provider.js';
import { RunTerminalWaiter, type TerminalOutcome } from './runTerminalWaiter.service.js';

// ---------------------------------------------------------------------------
// Fakes. The waiter uses a QueryBuilder (createQueryBuilder → where → andWhere
// → addSelect → getOne) so it can org-scope the lookup AND addSelect the
// `select:false` `result` column, mirroring runInspector.service.ts.
// ---------------------------------------------------------------------------

interface FakeQb {
  select: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  addSelect: jest.Mock;
  getOne: jest.Mock<Promise<Partial<FlowRun> | null>, []>;
}

function makeQb(): FakeQb {
  const qb: FakeQb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    getOne: jest.fn<Promise<Partial<FlowRun> | null>, []>(),
  };
  return qb;
}

function makeRepo(qb: FakeQb): jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>> {
  return {
    createQueryBuilder: jest.fn(() => qb as unknown as SelectQueryBuilder<FlowRun>),
  };
}

interface FakeRedis {
  on: jest.Mock;
  off: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
  quit: jest.Mock;
  disconnect: jest.Mock;
  /** test helper: fire an event to every registered listener */
  emit: (event: string, ...args: unknown[]) => void;
}

function makeFakeRedis(): FakeRedis {
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  const redis: FakeRedis = {
    on: jest.fn((event: string, cb: (...a: unknown[]) => void) => {
      (handlers[event] ??= []).push(cb);
      return redis;
    }),
    off: jest.fn((event: string, cb: (...a: unknown[]) => void) => {
      handlers[event] = (handlers[event] ?? []).filter((h) => h !== cb);
      return redis;
    }),
    subscribe: jest.fn().mockResolvedValue(1),
    // unsubscribe/quit are real ioredis methods but production code no
    // longer awaits them in teardown (see disconnect() rationale below) —
    // kept here only so a test can still simulate "these never settle" for
    // the regression test that proves we no longer wait on them.
    unsubscribe: jest.fn().mockResolvedValue(undefined),
    quit: jest.fn().mockResolvedValue('OK'),
    disconnect: jest.fn(),
    emit: (event: string, ...args: unknown[]) => {
      for (const h of handlers[event] ?? []) h(...args);
    },
  };
  return redis;
}

/**
 * Resolves once the given promise settles (fulfilled OR rejected), WITHOUT
 * ever awaiting the promise itself — awaiting `p` directly would hang the
 * test forever if `p` never settles, which is exactly the bug case under
 * test. Callers advance fake timers, then check `settled` after this.
 */
function trackSettled(p: Promise<unknown>): { settled: () => boolean } {
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { settled: () => settled };
}

const RUN_ID = 'run-1';
const ORG_ID = 'org-1';
const CHANNEL = runEventsChannel(RUN_ID);

async function buildWaiter(qb: FakeQb, factory: jest.Mock): Promise<RunTerminalWaiter> {
  const moduleRef = await Test.createTestingModule({
    providers: [RunTerminalWaiter, { provide: getRepositoryToken(FlowRun, 'read'), useValue: makeRepo(qb) }, { provide: RUN_SUBSCRIBE_REDIS_FACTORY, useValue: factory }],
  }).compile();
  return moduleRef.get(RunTerminalWaiter);
}

/** Flush the microtask queue without advancing any timer. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('RunTerminalWaiter', () => {
  let qb: FakeQb;
  let fakeRedis: FakeRedis;
  let factory: jest.Mock;
  let waiter: RunTerminalWaiter;

  beforeEach(async () => {
    jest.useFakeTimers();
    qb = makeQb();
    fakeRedis = makeFakeRedis();
    factory = jest.fn(() => fakeRedis as unknown as Redis);
    waiter = await buildWaiter(qb, factory);
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('org-scopes the DB read, narrows the projection, and addSelects the select:false result column', async () => {
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null });
    await waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    // Narrowed projection (Fix 2): status + error explicit, result via addSelect
    // (it's select:false on the entity) — NOT the full default projection,
    // since this read fires on every poll tick / wake on the hot path.
    expect(qb.select).toHaveBeenCalledWith(['run.status', 'run.error']);
    expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId: RUN_ID });
    expect(qb.andWhere).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: ORG_ID });
    expect(qb.addSelect).toHaveBeenCalledWith('run.result');
  });

  it('returns immediately WITHOUT subscribing when the run is already terminal on entry', async () => {
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null });

    const outcome = await waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);

    expect(outcome).toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null });
    // No connection is even constructed on the fast path.
    expect(factory).not.toHaveBeenCalled();
    expect(fakeRedis.subscribe).not.toHaveBeenCalled();
    expect(qb.getOne).toHaveBeenCalledTimes(1);
  });

  it('returns terminal from the DB poll alone when NO pub/sub message ever arrives (validation-FAILED / bridge-off path)', async () => {
    // entry read + post-subscribe read: still RUNNING. First poll (1s): FAILED.
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null })
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null })
      .mockResolvedValue({ status: RunStatusENUM.FAILED, result: null, error: { message: 'boom' } });

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0); // let entry read + subscribe + post-subscribe read settle (both RUNNING)
    // no pub/sub emit at all — advance to the first poll at 1s
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.FAILED, result: null, error: { message: 'boom' } });
    // finally cleanup ran on the terminal path.
    expect(fakeRedis.disconnect).toHaveBeenCalled();
    expect(fakeRedis.off).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('wakes an EARLY authoritative DB read on a run-finished pub/sub message (before the 1s poll)', async () => {
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // entry
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // post-subscribe
      .mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: { rows: 3 }, error: null }); // message-triggered

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0); // settle entry + subscribe + post-subscribe (RUNNING, RUNNING)
    expect(fakeRedis.subscribe).toHaveBeenCalledWith(CHANNEL);

    // The message is only a hint; the DB read (not the payload) decides the outcome.
    fakeRedis.emit('message', CHANNEL, JSON.stringify({ type: 'run-finished', runId: RUN_ID, ts: Date.now(), status: 'SUCCEEDED', category: 'terminal' }));
    await flushMicrotasks();

    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { rows: 3 }, error: null });
    // Resolved via the message wake — the 1s poll timer never had to fire.
    expect(qb.getOne).toHaveBeenCalledTimes(3);
    expect(fakeRedis.disconnect).toHaveBeenCalled();
  });

  it('ignores non-run-finished pub/sub messages on our own channel (lifecycle/streaming noise), then resolves via poll', async () => {
    // The bridge publishes EVERY run event on kf:run:<runId> — run-started,
    // per-vertex started/built, LLM token/content-block events for a
    // streaming component. Only `run-finished` should wake an early read.
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // entry
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // post-subscribe
      .mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null }); // poll

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0); // entry + post-subscribe settle (both RUNNING)
    const callsAfterSetup = qb.getOne.mock.calls.length;

    fakeRedis.emit('message', CHANNEL, JSON.stringify({ type: 'run-started', runId: RUN_ID, ts: Date.now(), category: 'lifecycle' }));
    await flushMicrotasks();
    // A non-terminal-type message on OUR channel must NOT trigger a DB read.
    expect(qb.getOne.mock.calls.length).toBe(callsAfterSetup);

    // The run stays RUNNING until the 1s poll backstop fires and observes it.
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null });
  });

  it('ignores malformed (non-JSON) pub/sub messages on our own channel — the poll remains the backstop', async () => {
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // entry
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // post-subscribe
      .mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: null, error: null }); // poll

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0);
    const callsAfterSetup = qb.getOne.mock.calls.length;

    fakeRedis.emit('message', CHANNEL, 'not-json{{{');
    await flushMicrotasks();
    expect(qb.getOne.mock.calls.length).toBe(callsAfterSetup);

    await jest.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: null, error: null });
  });

  it('ignores pub/sub messages for OTHER channels', async () => {
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.RUNNING, result: null, error: null });

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0);
    const callsAfterSetup = qb.getOne.mock.calls.length;

    fakeRedis.emit('message', 'kf:run:some-other-run', JSON.stringify({ type: 'run-finished' }));
    await flushMicrotasks();

    // No additional DB read triggered by the foreign-channel message.
    expect(qb.getOne.mock.calls.length).toBe(callsAfterSetup);

    // Cleanly time it out so the pending promise settles.
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'timeout' });
  });

  it('resolves to {state:timeout} when the DB never reaches terminal within timeoutMs', async () => {
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.RUNNING, result: null, error: null });

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 5_000);
    await jest.advanceTimersByTimeAsync(5_000);

    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'timeout' });
    // finally cleanup ran on the timeout path too.
    expect(fakeRedis.disconnect).toHaveBeenCalled();
    expect(fakeRedis.off).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('cleans up (unsubscribe + quit) even when a poll DB read throws', async () => {
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // entry
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // post-subscribe
      .mockRejectedValue(new Error('db down')); // first poll throws

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    // Attach the rejection handler BEFORE advancing timers, so the rejection
    // that fires inside advanceTimersByTimeAsync is never momentarily unhandled.
    const assertion = expect(p).rejects.toThrow('db down');
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_000); // trigger the throwing poll

    await assertion;
    expect(fakeRedis.disconnect).toHaveBeenCalled();
    expect(fakeRedis.off).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('degrades to poll-only (does NOT fail) when SUBSCRIBE errors, since pub/sub is only a hint', async () => {
    fakeRedis.subscribe.mockRejectedValue(new Error('redis down'));
    qb.getOne
      .mockResolvedValueOnce({ status: RunStatusENUM.RUNNING, result: null, error: null }) // entry
      .mockResolvedValue({ status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null }); // poll

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    await jest.advanceTimersByTimeAsync(0); // entry read (RUNNING) + subscribe rejects (swallowed)
    await jest.advanceTimersByTimeAsync(1_000); // first poll finds it terminal

    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { ok: true }, error: null });
    expect(fakeRedis.disconnect).toHaveBeenCalled();
  });

  it('propagates an entry-read error without ever subscribing (nothing to clean up)', async () => {
    qb.getOne.mockRejectedValue(new Error('db down'));

    await expect(waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000)).rejects.toThrow('db down');
    expect(factory).not.toHaveBeenCalled();
    expect(fakeRedis.subscribe).not.toHaveBeenCalled();
  });

  it('treats every non-terminal status as not-yet-done', async () => {
    for (const status of [RunStatusENUM.QUEUED, RunStatusENUM.RUNNING]) {
      qb.getOne.mockReset();
      qb.getOne.mockResolvedValue({ status, result: null, error: null });
      fakeRedis.disconnect.mockClear();
      const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 3_000);
      await jest.advanceTimersByTimeAsync(3_000);
      await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'timeout' });
    }
  });

  it.each([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED])('treats %s as terminal on entry', async (status) => {
    qb.getOne.mockResolvedValue({ status, result: null, error: null });
    const outcome = await waiter.waitForTerminal(RUN_ID, ORG_ID, 30_000);
    expect(outcome).toEqual<TerminalOutcome>({ state: 'terminal', status, result: null, error: null });
    expect(factory).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Redis-outage regression (review finding #2): a connection created with
  // `maxRetriesPerRequest: null` + ioredis's default forever retry strategy +
  // the offline command queue means `unsubscribe`/`quit` NEVER settle while
  // Redis is unreachable — if `finally` awaits them, `waitForTerminal` never
  // returns even after its own deadline fired, and every MCP `tools/call`
  // hangs forever. These tests simulate that "never settles" Redis and prove
  // the wait still resolves at the deadline via `disconnect()` (synchronous
  // socket teardown — no round trip, so it can't hang, and it stops ioredis's
  // retry loop).
  // -------------------------------------------------------------------------

  it('does not hang past the deadline when unsubscribe/quit never resolve (Redis unreachable) — teardown uses disconnect(), not awaited unsubscribe/quit', async () => {
    fakeRedis.unsubscribe.mockReturnValue(new Promise(() => {})); // never settles
    fakeRedis.quit.mockReturnValue(new Promise(() => {})); // never settles
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.RUNNING, result: null, error: null }); // never terminal

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 5_000);
    // Never `await p` directly here — on the pre-fix code this promise never
    // settles, and awaiting it would hang the test itself. Track settlement
    // via a side-channel flag instead.
    const tracker = trackSettled(p);

    await jest.advanceTimersByTimeAsync(5_000); // fire the deadline
    await flushMicrotasks();

    expect(tracker.settled()).toBe(true); // the key regression check: NOT stuck in `finally`
    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'timeout' });
    expect(fakeRedis.disconnect).toHaveBeenCalled();
    // Locks in the fix: teardown no longer awaits these at all.
    expect(fakeRedis.unsubscribe).not.toHaveBeenCalled();
    expect(fakeRedis.quit).not.toHaveBeenCalled();
  });

  it('cleans up via disconnect() even when subscribe() itself never resolves (connection never established)', async () => {
    fakeRedis.subscribe.mockReturnValue(new Promise(() => {})); // simulates an offline-queued SUBSCRIBE that never settles
    qb.getOne.mockResolvedValue({ status: RunStatusENUM.RUNNING, result: null, error: null }); // never terminal

    const p = waiter.waitForTerminal(RUN_ID, ORG_ID, 3_000);
    const tracker = trackSettled(p);

    await jest.advanceTimersByTimeAsync(3_000); // fire the deadline
    await flushMicrotasks();

    expect(tracker.settled()).toBe(true);
    await expect(p).resolves.toEqual<TerminalOutcome>({ state: 'timeout' });
    // No leaked retry loop: disconnect() runs in `finally` regardless of
    // whether the initial SUBSCRIBE ever established.
    expect(fakeRedis.disconnect).toHaveBeenCalled();
  });
});
