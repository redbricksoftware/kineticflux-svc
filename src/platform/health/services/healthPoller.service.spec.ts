// svc/src/platform/health/services/healthPoller.service.spec.ts
import type { Redis } from 'ioredis';
import type { HealthProbe } from '../probes/healthProbe.interface.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import { HealthPollerService } from './healthPoller.service.js';
import type { HealthStateService } from './healthState.service.js';
import type { HealthTransitionWriterService } from './healthTransitionWriter.service.js';

/**
 * Hand-rolled Redis mock that implements the minimal surface needed by HealthPollerService:
 * - set(key, value, 'PX', ttlMs, 'NX') → 'OK' if key absent/expired, null if key present
 * - set(key, value, 'PX', ttlMs)        → 'OK' always (no NX)
 */
function makeLockRedis(): Redis {
  const store = new Map<string, { value: string; expiresAt: number }>();

  const set = jest.fn((key: string, value: string, ...args: unknown[]): Promise<'OK' | null> => {
    const hasNX = args.includes('NX');
    const pxIdx = args.indexOf('PX');
    const ttl = pxIdx !== -1 ? (args[pxIdx + 1] as number) : 0;
    const expiresAt = ttl > 0 ? Date.now() + ttl : Infinity;

    if (hasNX) {
      const existing = store.get(key);
      if (existing && existing.expiresAt > Date.now()) {
        // Key is held and not expired — NX refuses
        return Promise.resolve(null);
      }
    }

    store.set(key, { value, expiresAt });
    return Promise.resolve('OK');
  }) as unknown as Redis['set'];

  return { set } as unknown as Redis;
}

function fakeProbe(id: string, status: 'up' | 'down'): HealthProbe {
  return { id, kind: 'service', displayName: id, probe: jest.fn().mockResolvedValue({ status }) };
}

// Plain jest.Mock bags so `expect(state.x)` / `expect(writer.x)` don't trip
// unbound-method; cast to the real services at the constructor boundary.
type StateMock = { recordProbe: jest.Mock };
type WriterMock = { write: jest.Mock };

describe('HealthPollerService', () => {
  let state: StateMock;
  let writer: WriterMock;
  let redis: Redis;

  beforeEach(() => {
    state = { recordProbe: jest.fn().mockResolvedValue(null) };
    writer = { write: jest.fn() };
    redis = makeLockRedis();
  });

  it('skips the cycle when SETNX leader lock fails', async () => {
    // Pre-populate the lock key as held by another pod
    await redis.set('kf:health:poller-leader', 'other-pod', 'PX', 10_000);

    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, redis, 'me');
    await svc.runOnce();

    expect((probe as unknown as { probe: jest.Mock }).probe).not.toHaveBeenCalled();
  });

  it('runs all probes in parallel when leader and forwards transitions', async () => {
    state.recordProbe.mockResolvedValueOnce({
      entityId: 'a',
      fromStatus: 'unknown',
      toStatus: 'up',
      atTs: new Date(),
      errorSummary: null,
    });

    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, redis, 'me');
    await svc.runOnce();

    expect((probe as unknown as { probe: jest.Mock }).probe).toHaveBeenCalled();
    expect(writer.write).toHaveBeenCalledTimes(1);
  });

  it('treats a hanging probe as down with timeout error', async () => {
    jest.useFakeTimers();

    const hang: HealthProbe = {
      id: 'h',
      kind: 'service',
      displayName: 'h',
      probe: () => new Promise(() => {}),
    };
    const registry = new HealthProbeRegistry([hang]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, redis, 'me');

    const p = svc.runOnce();
    await jest.advanceTimersByTimeAsync(5_500);
    await p;

    const [entityId, result, atTs] = state.recordProbe.mock.calls[0] as [string, { status?: unknown; errorSummary?: unknown }, unknown];
    expect(entityId).toBe('h');
    expect(result.status).toBe('down');
    expect(result.errorSummary).toMatch(/timed out/);
    expect(atTs).toBeInstanceOf(Date);

    jest.useRealTimers();
  });
});
