import { CreditHoldHeartbeat, DEFAULT_HEARTBEAT_INTERVAL_MS, MAX_HEARTBEAT_INTERVAL_MS, MIN_HEARTBEAT_INTERVAL_MS } from './creditHoldHeartbeat.service.js';
import type { BudgetGate } from './budgetGate.service.js';

/**
 * WS-D/R4 item 1 — the heartbeat that keeps a live credit hold from being
 * reclaimed by token-svc's absolute max-hold TTL (default 15 min) while the
 * work it gates is still running.
 */
describe('CreditHoldHeartbeat', () => {
  const ORG = 'org-1';
  const RES = '11111111-1111-4111-8111-111111111111';
  const ENV_KEY = 'CREDIT_HOLD_HEARTBEAT_INTERVAL_MS';

  let gate: { extendCredits: jest.Mock };
  let hb: CreditHoldHeartbeat;

  beforeEach(() => {
    jest.useFakeTimers();
    delete process.env[ENV_KEY];
    gate = { extendCredits: jest.fn().mockResolvedValue('extended') };
    hb = new CreditHoldHeartbeat(gate as unknown as BudgetGate);
  });
  afterEach(() => {
    hb.onModuleDestroy();
    jest.useRealTimers();
    delete process.env[ENV_KEY];
  });

  /** Advance timers AND drain the microtask queue the async tick body runs on. */
  async function tick(ms: number): Promise<void> {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
  }

  it('does not call extend until the first interval elapses (reserve just happened)', async () => {
    hb.start(ORG, RES);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS - 1);
    expect(gate.extendCredits).not.toHaveBeenCalled();

    await tick(1);
    expect(gate.extendCredits).toHaveBeenCalledWith(ORG, RES);
  });

  it('keeps extending on every interval while the hold stays alive', async () => {
    const handle = hb.start(ORG, RES);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);

    expect(gate.extendCredits).toHaveBeenCalledTimes(3);
    expect(handle.isAlive()).toBe(true);
  });

  it('stops and marks the hold dead when a tick reports expired', async () => {
    gate.extendCredits.mockResolvedValue('expired');
    const handle = hb.start(ORG, RES);

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(handle.isAlive()).toBe(false);

    // No further ticks against a hold token-svc has already reclaimed.
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 3);
    expect(gate.extendCredits).toHaveBeenCalledTimes(1);
  });

  it('stops on noop too — an unknown/released/consumed hold is equally not worth heartbeating', async () => {
    gate.extendCredits.mockResolvedValue('noop');
    const handle = hb.start(ORG, RES);

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(handle.isAlive()).toBe(false);
    expect(gate.extendCredits).toHaveBeenCalledTimes(1);
  });

  it('keeps ticking after an "unknown" result — a degraded token-svc is not a dead hold', async () => {
    gate.extendCredits.mockResolvedValueOnce('unknown').mockResolvedValue('extended');
    const handle = hb.start(ORG, RES);

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(handle.isAlive()).toBe(true);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(gate.extendCredits).toHaveBeenCalledTimes(2);
    expect(handle.isAlive()).toBe(true);
  });

  it('survives a tick that rejects outright (extendCredits is not supposed to throw, but a timer callback must never produce an unhandled rejection)', async () => {
    gate.extendCredits.mockRejectedValueOnce(new Error('boom')).mockResolvedValue('extended');
    const handle = hb.start(ORG, RES);

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(handle.isAlive()).toBe(true);
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(gate.extendCredits).toHaveBeenCalledTimes(2);
  });

  it('never overlaps ticks — a slow extend does not queue a second one behind it', async () => {
    let settle: (v: string) => void = () => {};
    gate.extendCredits.mockReturnValue(new Promise<string>((r) => (settle = r)));
    hb.start(ORG, RES);

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(gate.extendCredits).toHaveBeenCalledTimes(1);

    // Two more intervals pass while the first call is still in flight.
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
    expect(gate.extendCredits).toHaveBeenCalledTimes(1);

    settle('extended');
    await Promise.resolve();
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(gate.extendCredits).toHaveBeenCalledTimes(2);
  });

  it('stop() halts the timer and is idempotent', async () => {
    const handle = hb.start(ORG, RES);
    handle.stop();
    handle.stop();

    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 3);
    expect(gate.extendCredits).not.toHaveBeenCalled();
  });

  it('stop() does NOT mark the hold dead — a stopped heartbeat says nothing about the hold', () => {
    const handle = hb.start(ORG, RES);
    handle.stop();
    expect(handle.isAlive()).toBe(true);
  });

  it('onModuleDestroy stops every live heartbeat so shutdown leaks no timers', async () => {
    hb.start(ORG, RES);
    hb.start('org-2', '22222222-2222-4222-8222-222222222222');

    hb.onModuleDestroy();
    await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
    expect(gate.extendCredits).not.toHaveBeenCalled();
  });

  describe('interval configuration', () => {
    it('honours CREDIT_HOLD_HEARTBEAT_INTERVAL_MS', async () => {
      process.env[ENV_KEY] = '60000';
      hb.start(ORG, RES);

      await tick(60_000);
      expect(gate.extendCredits).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['below the floor', String(MIN_HEARTBEAT_INTERVAL_MS - 1), MIN_HEARTBEAT_INTERVAL_MS],
      ['above the ceiling', String(MAX_HEARTBEAT_INTERVAL_MS + 1), MAX_HEARTBEAT_INTERVAL_MS],
    ])('clamps a value %s', async (_label, envValue, expected) => {
      process.env[ENV_KEY] = envValue;
      hb.start(ORG, RES);

      await tick(expected - 1);
      expect(gate.extendCredits).not.toHaveBeenCalled();
      await tick(1);
      expect(gate.extendCredits).toHaveBeenCalledTimes(1);
    });

    it.each(['not-a-number', '0', '-5', ''])('falls back to the default for the unusable value %p', async (envValue) => {
      process.env[ENV_KEY] = envValue;
      hb.start(ORG, RES);

      await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
      expect(gate.extendCredits).toHaveBeenCalledTimes(1);
    });

    it('the default leaves room for at least two ticks inside token-svc’s 15-minute max hold', () => {
      expect(DEFAULT_HEARTBEAT_INTERVAL_MS * 2).toBeLessThan(15 * 60 * 1000);
    });
  });

  describe('withHeartbeat', () => {
    it('runs the work with a heartbeat and reports the hold still alive', async () => {
      const result = await hb.withHeartbeat(ORG, RES, () => Promise.resolve('done'));
      expect(result).toEqual({ result: 'done', holdAlive: true });
    });

    it('reports holdAlive:false when the hold expired mid-work, so the caller re-gates instead of billing it', async () => {
      gate.extendCredits.mockResolvedValue('expired');
      const promise = hb.withHeartbeat(ORG, RES, async () => {
        await tick(DEFAULT_HEARTBEAT_INTERVAL_MS);
        return 'done';
      });

      await expect(promise).resolves.toEqual({ result: 'done', holdAlive: false });
    });

    it('stops the heartbeat even when the work throws, and rethrows', async () => {
      await expect(hb.withHeartbeat(ORG, RES, () => Promise.reject(new Error('work failed')))).rejects.toThrow('work failed');

      await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
      expect(gate.extendCredits).not.toHaveBeenCalled();
    });

    it('does not start a timer at all for a null reservation id (nothing was held)', async () => {
      const result = await hb.withHeartbeat(ORG, null, () => Promise.resolve(7));
      expect(result).toEqual({ result: 7, holdAlive: false });

      await tick(DEFAULT_HEARTBEAT_INTERVAL_MS * 2);
      expect(gate.extendCredits).not.toHaveBeenCalled();
    });
  });
});
