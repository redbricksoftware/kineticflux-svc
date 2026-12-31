/**
 * ReaperProbe spec — hand-written Redis SCAN mock (ioredis-mock is not
 * installed in svc). The mock honours the
 * MATCH pattern rather than ignoring it.
 */
import { ReaperProbe } from './reaper.probe.js';
import { REAPER_HEALTH_KEY_PREFIX } from './runnerHealthKeys.js';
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

  it('matches the runner-side default key shape', () => {
    // Cross-package contract (RUN-ARCH-001): the runner defaults to
    // `kf:health:reaper` in runner/src/worker/redisKeys.ts. If either side's
    // default moves without the other, the probe silently reports down forever.
    expect(REAPER_HEALTH_KEY_PREFIX).toBe('kf:health:reaper');
  });
});
