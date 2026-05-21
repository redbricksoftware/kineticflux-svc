// svc/src/platform/health/services/healthPoller.service.spec.ts
import type Redis from 'ioredis';
import type { HealthProbe } from '../probes/healthProbe.interface';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry';
import { HealthPollerService } from './healthPoller.service';
import type { HealthStateService } from './healthState.service';
import type { HealthTransitionWriterService } from './healthTransitionWriter.service';

/**
 * Hand-rolled Redis mock that implements the minimal surface needed by HealthPollerService:
 * - set(key, value, 'PX', ttlMs, 'NX') → 'OK' if key absent/expired, null if key present
 * - set(key, value, 'PX', ttlMs)        → 'OK' always (no NX)
 */
function makeLockRedis(): Redis {
  const store = new Map<string, { value: string; expiresAt: number }>();

  const set = jest.fn(
    async (key: string, value: string, ...args: unknown[]): Promise<'OK' | null> => {
      const hasNX = args.includes('NX');
      const pxIdx = args.indexOf('PX');
      const ttl = pxIdx !== -1 ? (args[pxIdx + 1] as number) : 0;
      const expiresAt = ttl > 0 ? Date.now() + ttl : Infinity;

      if (hasNX) {
        const existing = store.get(key);
        if (existing && existing.expiresAt > Date.now()) {
          // Key is held and not expired — NX refuses
          return null;
        }
      }

      store.set(key, { value, expiresAt });
      return 'OK';
    },
  ) as unknown as Redis['set'];

  return { set } as unknown as Redis;
}

function fakeProbe(id: string, status: 'up' | 'down'): HealthProbe {
  return { id, kind: 'service', displayName: id, probe: jest.fn().mockResolvedValue({ status }) };
}

describe('HealthPollerService', () => {
  let state: jest.Mocked<HealthStateService>;
  let writer: jest.Mocked<HealthTransitionWriterService>;
  let redis: Redis;

  beforeEach(() => {
    state = { recordProbe: jest.fn().mockResolvedValue(null) } as any;
    writer = { write: jest.fn() } as any;
    redis = makeLockRedis();
  });

  it('skips the cycle when SETNX leader lock fails', async () => {
    // Pre-populate the lock key as held by another pod
    await redis.set('kf:health:poller-leader', 'other-pod', 'PX', 10_000);

    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state, writer, redis, 'me');
    await svc.runOnce();

    expect(probe.probe).not.toHaveBeenCalled();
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
    const svc = new HealthPollerService(registry, state, writer, redis, 'me');
    await svc.runOnce();

    expect(probe.probe).toHaveBeenCalled();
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
    const svc = new HealthPollerService(registry, state, writer, redis, 'me');

    const p = svc.runOnce();
    await jest.advanceTimersByTimeAsync(5_500);
    await p;

    expect(state.recordProbe).toHaveBeenCalledWith(
      'h',
      expect.objectContaining({ status: 'down', errorSummary: expect.stringMatching(/timed out/) }),
      expect.any(Date),
    );

    jest.useRealTimers();
  });
});
