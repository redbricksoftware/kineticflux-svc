/**
 * HealthStateService spec — uses a hand-rolled Redis hash mock because
 * ioredis-mock is not installed in svc. The mock implements hget/hgetall/hset/expire
 * against an in-memory Map<field, value> for the single hash key used by this service.
 */
import { HealthStateService } from './healthState.service.js';
import type { Redis } from 'ioredis';

function makeHashRedis(): Redis {
  const store = new Map<string, string>();
  return {
    hget: jest.fn((_key: string, field: string) => Promise.resolve(store.get(field) ?? null)),
    hgetall: jest.fn((_key: string) => {
      if (store.size === 0) return Promise.resolve({});
      const out: Record<string, string> = {};
      for (const [k, v] of store.entries()) out[k] = v;
      return Promise.resolve(out);
    }),
    hset: jest.fn((_key: string, field: string, value: string) => {
      store.set(field, value);
      return Promise.resolve(1);
    }),
    expire: jest.fn(() => Promise.resolve(1)),
  } as unknown as Redis;
}

function svc(redis: Redis = makeHashRedis()) {
  return new HealthStateService(redis);
}

describe('HealthStateService', () => {
  it('seeds unknown on first probe write', async () => {
    const s = svc();
    const t = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    expect(t).toEqual({
      entityId: 'postgres-primary',
      fromStatus: 'unknown',
      toStatus: 'up',
      atTs: new Date('2026-05-21T10:00:00Z'),
      errorSummary: null,
    });
  });

  it('does NOT fire a transition on stable up', async () => {
    const s = svc();
    await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    const t = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:10Z'));
    expect(t).toBeNull();
  });

  it('requires TWO consecutive failures to flip up→down', async () => {
    const s = svc();
    await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    const first = await s.recordProbe('postgres-primary', { status: 'down', errorSummary: 'x' }, new Date('2026-05-21T10:00:10Z'));
    expect(first).toBeNull(); // first failure absorbed
    const second = await s.recordProbe('postgres-primary', { status: 'down', errorSummary: 'x' }, new Date('2026-05-21T10:00:20Z'));
    expect(second).toMatchObject({ fromStatus: 'up', toStatus: 'down', errorSummary: 'x' });
  });

  it('requires TWO consecutive successes to flip down→up', async () => {
    const s = svc();
    // get to down
    await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    await s.recordProbe('postgres-primary', { status: 'down' }, new Date('2026-05-21T10:00:10Z'));
    await s.recordProbe('postgres-primary', { status: 'down' }, new Date('2026-05-21T10:00:20Z'));
    // first success: no transition yet
    const first = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:30Z'));
    expect(first).toBeNull();
    // second consecutive success: transition fires
    const recover = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:40Z'));
    expect(recover).toMatchObject({ fromStatus: 'down', toStatus: 'up' });
  });

  it('resets down→up debounce if a failure interrupts the recovery', async () => {
    const s = svc();
    // get to down
    await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    await s.recordProbe('postgres-primary', { status: 'down' }, new Date('2026-05-21T10:00:10Z'));
    await s.recordProbe('postgres-primary', { status: 'down' }, new Date('2026-05-21T10:00:20Z'));
    // first success, then another failure (flap)
    await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:30Z'));
    const interrupted = await s.recordProbe('postgres-primary', { status: 'down', errorSummary: 'blip' }, new Date('2026-05-21T10:00:40Z'));
    expect(interrupted).toBeNull(); // already down, no new transition
    // now two clean successes from down
    const noRecover = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:00:50Z'));
    expect(noRecover).toBeNull(); // only 1st success
    const recover = await s.recordProbe('postgres-primary', { status: 'up' }, new Date('2026-05-21T10:01:00Z'));
    expect(recover).toMatchObject({ fromStatus: 'down', toStatus: 'up' });
  });

  it('records unknown without firing a transition and preserves the prior transition timestamp', async () => {
    const s = svc();
    await s.recordProbe('eval-svc', { status: 'up' }, new Date('2026-05-21T10:00:00Z'));
    const noTrans = await s.recordProbe('eval-svc', { status: 'unknown', errorSummary: 'EVAL_SVC_BASE_URL not set' }, new Date('2026-05-21T10:00:10Z'));
    expect(noTrans).toBeNull();
    const st = await s.readState('eval-svc');
    expect(st).toMatchObject({
      status: 'unknown',
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastTransitionAt: '2026-05-21T10:00:00.000Z',
      lastErrorSummary: 'EVAL_SVC_BASE_URL not set',
    });
  });

  it('fires unknown→up transition when config becomes available', async () => {
    const s = svc();
    await s.recordProbe('eval-svc', { status: 'unknown', errorSummary: 'unset' }, new Date('2026-05-21T10:00:00Z'));
    const t = await s.recordProbe('eval-svc', { status: 'up' }, new Date('2026-05-21T10:00:10Z'));
    expect(t).toMatchObject({ fromStatus: 'unknown', toStatus: 'up' });
  });

  it('readState returns null when entity unseen', async () => {
    const s = svc();
    await expect(s.readState('nope')).resolves.toBeNull();
  });

  it('readAllStates returns the full hash', async () => {
    const s = svc();
    await s.recordProbe('a', { status: 'up' }, new Date());
    await s.recordProbe('b', { status: 'up' }, new Date());
    const all = await s.readAllStates();
    expect(Object.keys(all).sort()).toEqual(['a', 'b']);
  });
});
