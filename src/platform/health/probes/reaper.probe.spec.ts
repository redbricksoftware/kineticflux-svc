/**
 * ReaperProbe spec — hand-written Redis SCAN mock (ioredis-mock is not
 * installed in svc), mirroring runnerPool.probe.spec.ts. The mock honours the
 * MATCH pattern rather than ignoring it, because the single most important
 * property here is that the reaper and worker key spaces do NOT bleed into each
 * other: a probe that matched both would report a healthy reaper whenever any
 * worker was alive, and the worker pool would count reapers as workers.
 */
import { ReaperProbe } from './reaper.probe.js';
import { RunnerPoolProbe } from './runnerPool.probe.js';
import { REAPER_HEALTH_KEY_PREFIX, WORKER_HEALTH_KEY_PREFIX } from './runnerHealthKeys.js';
import type { Redis } from 'ioredis';

/** SCAN mock that actually applies the caller's MATCH pattern (prefix + '*'). */
function makeScanRedis(keys: string[]): Redis {
  return {
    scan: jest.fn().mockImplementation((_cursor: string, _matchToken: string, pattern: string) => {
      const prefix = pattern.replace(/\*$/, '');
      return Promise.resolve(['0', keys.filter((k) => k.startsWith(prefix))]);
    }),
  } as unknown as Redis;
}

describe('ReaperProbe', () => {
  it('reports up with the live reaper ids', async () => {
    const res = await new ReaperProbe(makeScanRedis([`${REAPER_HEALTH_KEY_PREFIX}:reaper-1`, `${REAPER_HEALTH_KEY_PREFIX}:reaper-2`])).probe();

    expect(res.status).toBe('up');
    expect(res.detail?.reapersAlive).toBe(2);
    expect(res.detail?.reaperIds).toEqual(expect.arrayContaining(['reaper-1', 'reaper-2']));
  });

  it('reports down when no reaper key is live', async () => {
    // The whole point of the probe: orphan recovery depends on the reaper, and
    // a dead reaper loop is otherwise indistinguishable from "no crashes".
    const res = await new ReaperProbe(makeScanRedis([])).probe();

    expect(res.status).toBe('down');
    expect(res.errorSummary).toBe('no live reapers');
    expect(res.detail?.reapersAlive).toBe(0);
  });

  it('reports down when Redis is unreachable, with a truncated summary', async () => {
    const redis = { scan: jest.fn().mockRejectedValue(new Error('word '.repeat(50))) } as unknown as Redis;

    const res = await new ReaperProbe(redis).probe();

    expect(res.status).toBe('down');
    expect(res.errorSummary?.length).toBe(200);
  });

  it('is down when only WORKERS are alive — worker liveness is not reaper liveness', async () => {
    const res = await new ReaperProbe(makeScanRedis([`${WORKER_HEALTH_KEY_PREFIX}:w-1`, `${WORKER_HEALTH_KEY_PREFIX}:w-2`])).probe();

    expect(res.status).toBe('down');
    expect(res.detail?.reapersAlive).toBe(0);
  });

  it('does NOT let reaper keys inflate the worker-pool count', async () => {
    // The reason the prefixes are separate at all: RunnerPoolProbe counts what
    // it finds as the pool size, so a reaper landing under the worker prefix
    // would make the queue-health board overstate capacity.
    const keys = [`${WORKER_HEALTH_KEY_PREFIX}:w-1`, `${REAPER_HEALTH_KEY_PREFIX}:reaper-1`, `${REAPER_HEALTH_KEY_PREFIX}:reaper-2`];

    const pool = await new RunnerPoolProbe(makeScanRedis(keys)).probe();
    const reaper = await new ReaperProbe(makeScanRedis(keys)).probe();

    expect(pool.detail?.workersAlive).toBe(1);
    expect(pool.detail?.workerIds).toEqual(['w-1']);
    expect(reaper.detail?.reapersAlive).toBe(2);
  });

  it('the two prefixes are distinct and neither is a prefix of the other', () => {
    // A shared or nested prefix would silently reintroduce the cross-count the
    // separate key spaces exist to prevent.
    expect(REAPER_HEALTH_KEY_PREFIX).not.toBe(WORKER_HEALTH_KEY_PREFIX);
    expect(REAPER_HEALTH_KEY_PREFIX.startsWith(`${WORKER_HEALTH_KEY_PREFIX}:`)).toBe(false);
    expect(WORKER_HEALTH_KEY_PREFIX.startsWith(`${REAPER_HEALTH_KEY_PREFIX}:`)).toBe(false);
  });

  it('matches the runner-side default key shape', () => {
    // Cross-package contract (RUN-ARCH-001): the runner defaults to
    // `kf:health:reaper` in runner/src/worker/redisKeys.ts. If either side's
    // default moves without the other, the probe silently reports down forever.
    expect(REAPER_HEALTH_KEY_PREFIX).toBe('kf:health:reaper');
    expect(WORKER_HEALTH_KEY_PREFIX).toBe('kf:health:worker');
  });
});
