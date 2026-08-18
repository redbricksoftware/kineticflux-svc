import { withTimeout } from './withTimeout.js';

describe('withTimeout', () => {
  afterEach(() => jest.useRealTimers());

  it('resolves with the original value when it settles before the deadline', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1_000, () => 'timeout')).resolves.toBe('ok');
  });

  it('resolves with onTimeout() when the wrapped promise never settles', async () => {
    jest.useFakeTimers();
    const p = withTimeout<string>(new Promise<string>(() => {}), 3_000, () => 'degraded');
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toBe('degraded');
  });

  it('propagates a rejection that lands BEFORE the deadline (caller appends .catch)', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1_000, () => 'x')).rejects.toThrow('boom');
  });

  /**
   * Pins the asymmetry documented on `withTimeout`: once the deadline has won
   * the race, a LATER rejection of the wrapped promise is absorbed — it neither
   * reaches the caller nor escapes as an unhandledRejection.
   *
   * Load-bearing for every caller that survives its own deadline and keeps
   * running (RES-SVC-2's two boot-time XGROUP CREATEs). `Promise.race` attaches
   * a reject handler to `p.finally(...)` up front and that handler stays
   * attached after settlement, so the late failure is considered handled; if a
   * refactor ever dropped that property, `installProcessGuards` would turn the
   * late failure into `process.exit(1)` seconds after a wait we had chosen to
   * tolerate.
   *
   * The process-level half of that claim was verified out-of-band with a
   * standalone Node probe (a bare unhandled rejection fired
   * `process.on('unhandledRejection')`; this shape did not). It is not asserted
   * here because jest installs its own unhandledRejection handling, which makes
   * an in-harness probe report nothing regardless of the behaviour under test —
   * i.e. it would be a vacuously-green test. What IS asserted here is the
   * caller-visible half, which is what call sites actually depend on.
   */
  it('absorbs a rejection that lands AFTER the deadline (no throw to the caller)', async () => {
    let reject!: (e: Error) => void;
    const late = new Promise<void>((_res, rej) => (reject = rej));

    const raced = withTimeout<void | 'timed-out'>(late, 1, () => 'timed-out');
    await expect(raced).resolves.toBe('timed-out');

    // Reject only after the race has already settled, then give the microtask
    // queue several turns — awaiting the settled race again must still not throw.
    reject(new Error('late boom'));
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 5));
    await expect(raced).resolves.toBe('timed-out');
  });
});
