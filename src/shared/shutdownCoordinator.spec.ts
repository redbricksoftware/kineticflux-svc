import { Logger } from '@nestjs/common';
import { PRODUCER_PHASE_MIN_MS, SHUTDOWN_BUDGET_MS, ShutdownCoordinator, type ShutdownCloseable, type ShutdownPhase } from './shutdownCoordinator.js';

const never = (): Promise<void> => new Promise(() => undefined);

function closeable(label: string, phase: ShutdownPhase, close: () => Promise<void> = () => Promise.resolve()): ShutdownCloseable & { close: jest.Mock; force: jest.Mock } {
  return { label, phase, close: jest.fn(close), force: jest.fn() };
}

function track(p: Promise<void>): { settled: boolean } {
  const state = { settled: false };
  void p.then(() => {
    state.settled = true;
  });
  return state;
}

describe('ShutdownCoordinator', () => {
  let coordinator: ShutdownCoordinator;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    coordinator = new ShutdownCoordinator();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  it('closes consumers before the HTTP server stops, and leaves producers open', async () => {
    const worker = closeable('w', 'consumer');
    const queue = closeable('q', 'producer');
    coordinator.register(worker);
    coordinator.register(queue);

    await coordinator.beforeApplicationShutdown();
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(queue.close).not.toHaveBeenCalled();

    await coordinator.closePhase('producer');
    expect(queue.close).toHaveBeenCalledTimes(1);
    expect(worker.force).not.toHaveBeenCalled();
    expect(queue.force).not.toHaveBeenCalled();
  });

  it('closes in parallel', async () => {
    for (let i = 0; i < 5; i++) coordinator.register(closeable(`w${i}`, 'consumer', () => new Promise((resolve) => setTimeout(resolve, 1_000))));
    const run = track(coordinator.beforeApplicationShutdown());

    await jest.advanceTimersByTimeAsync(999);
    expect(run.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(run.settled).toBe(true);
  });

  it('runs a phase once, however many hooks ask for it', async () => {
    const queue = closeable('q', 'producer');
    coordinator.register(queue);
    await Promise.all([coordinator.closePhase('producer'), coordinator.closePhase('producer')]);
    await coordinator.closePhase('producer');
    expect(queue.close).toHaveBeenCalledTimes(1);
  });

  it('at the deadline, forces and names only what is still open', async () => {
    const stuck = closeable('stuck-worker', 'consumer', never);
    const fine = closeable('fine-worker', 'consumer');
    coordinator.register(stuck);
    coordinator.register(fine);
    const run = track(coordinator.beforeApplicationShutdown());

    await jest.advanceTimersByTimeAsync(SHUTDOWN_BUDGET_MS - 1);
    expect(run.settled).toBe(false);
    expect(stuck.force).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(run.settled).toBe(true);
    expect(stuck.force).toHaveBeenCalledTimes(1);
    expect(fine.force).not.toHaveBeenCalled();
    const message = String((warn.mock.calls as unknown[][])[0][0]);
    expect(message).toContain('kf_shutdown_deadline_exceeded');
    expect(message).toContain('stuck-worker');
    expect(message).not.toContain('fine-worker');
  });

  it('shares ONE deadline across both phases rather than giving each its own', async () => {
    coordinator.register(closeable('w', 'consumer', () => new Promise((resolve) => setTimeout(resolve, SHUTDOWN_BUDGET_MS - 5_000))));
    coordinator.register(closeable('q', 'producer', never));
    const consumers = coordinator.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(SHUTDOWN_BUDGET_MS - 5_000);
    await consumers;

    const producers = track(coordinator.closePhase('producer'));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(producers.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(producers.settled).toBe(true);
  });

  it('still gives producers a moment when consumers used the whole budget', async () => {
    coordinator.register(closeable('w', 'consumer', never));
    coordinator.register(closeable('q', 'producer', never));
    const consumers = coordinator.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(SHUTDOWN_BUDGET_MS);
    await consumers;

    const producers = track(coordinator.closePhase('producer'));
    await jest.advanceTimersByTimeAsync(PRODUCER_PHASE_MIN_MS - 1);
    expect(producers.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(producers.settled).toBe(true);
  });

  it('a failing close or force does not affect the others', async () => {
    const throwsSync = closeable('sync', 'consumer', () => {
      throw new Error('sync boom');
    });
    const rejects = closeable('async', 'consumer', () => Promise.reject(new Error('async boom')));
    const stuckA = closeable('stuck-a', 'consumer', never);
    stuckA.force.mockImplementation(() => {
      throw new Error('force boom');
    });
    const stuckB = closeable('stuck-b', 'consumer', never);
    for (const c of [throwsSync, rejects, stuckA, stuckB]) coordinator.register(c);

    const run = coordinator.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(SHUTDOWN_BUDGET_MS);
    await expect(run).resolves.toBeUndefined();
    expect(stuckB.force).toHaveBeenCalledTimes(1);
  });

  it('returns immediately when nothing is registered', async () => {
    await expect(coordinator.beforeApplicationShutdown()).resolves.toBeUndefined();
  });
});
