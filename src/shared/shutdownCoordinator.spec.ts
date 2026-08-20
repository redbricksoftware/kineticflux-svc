/**
 * `ShutdownCoordinator` — SHUTDOWN-DRAIN-HANG defect 2: Nest processes
 * `beforeApplicationShutdown` module by module, sequentially, so N per-module
 * bounded hooks cost N times their bound, not one. This collapses every
 * registered close into ONE `Promise.allSettled` under a single deadline.
 */
import { jest as jestEsm } from '@jest/globals';
import { ShutdownCoordinator } from './shutdownCoordinator.js';

describe('ShutdownCoordinator', () => {
  afterEach(() => jest.useRealTimers());

  it('closes every registered closeable', async () => {
    const coordinator = new ShutdownCoordinator();
    const closeA = jest.fn().mockResolvedValue(undefined);
    const closeB = jest.fn().mockResolvedValue(undefined);
    coordinator.register({ label: 'a', close: closeA });
    coordinator.register({ label: 'b', close: closeB });

    await coordinator.beforeApplicationShutdown();

    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).toHaveBeenCalledTimes(1);
  });

  it('closes everything IN PARALLEL, not serialized — N slow-but-fast-enough closes finish in one bound, not N bounds', async () => {
    const coordinator = new ShutdownCoordinator();
    const DELAY_MS = 50;
    const COUNT = 5;
    for (let i = 0; i < COUNT; i++) {
      coordinator.register({ label: `q${i}`, close: () => new Promise((resolve) => setTimeout(resolve, DELAY_MS)) });
    }

    const startedAt = Date.now();
    await coordinator.beforeApplicationShutdown();
    const elapsedMs = Date.now() - startedAt;

    // If these ran sequentially it would take ~COUNT*DELAY_MS; parallel takes ~DELAY_MS.
    expect(elapsedMs).toBeLessThan(DELAY_MS * COUNT);
  });

  it('does not hang when a registered close never settles — resolves at the shared deadline', async () => {
    jest.useFakeTimers();
    try {
      const coordinator = new ShutdownCoordinator();
      coordinator.register({ label: 'stuck', close: () => new Promise(() => undefined) });

      let settled = false;
      const p = coordinator.beforeApplicationShutdown().then(() => {
        settled = true;
      });

      await jest.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await p;
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('one rejecting close does not stop the others from closing (allSettled, not all)', async () => {
    const coordinator = new ShutdownCoordinator();
    const closeGood = jest.fn().mockResolvedValue(undefined);
    coordinator.register({ label: 'bad', close: () => Promise.reject(new Error('boom')) });
    coordinator.register({ label: 'good', close: closeGood });

    await expect(coordinator.beforeApplicationShutdown()).resolves.toBeUndefined();
    expect(closeGood).toHaveBeenCalledTimes(1);
  });

  it('warns with a greppable marker when the shared deadline is hit', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const coordinator = new ShutdownCoordinator();
      coordinator.register({ label: 'stuck', close: () => new Promise(() => undefined) });

      const p = coordinator.beforeApplicationShutdown();
      await jest.advanceTimersByTimeAsync(5_001);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_shutdown_coordinator_timed_out'))).toBe(true);
      expect(messages.some((m) => m.includes('stuck'))).toBe(true);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('is a fast no-op when nothing is registered', async () => {
    const coordinator = new ShutdownCoordinator();
    await expect(coordinator.beforeApplicationShutdown()).resolves.toBeUndefined();
  });
});
