import { RedisHealthProbe } from './redisHealth.probe.js';
import type { Redis } from 'ioredis';

function makeRedis(pingResult: string | Error): Redis {
  return {
    ping: jest.fn().mockImplementation(() => (pingResult instanceof Error ? Promise.reject(pingResult) : Promise.resolve(pingResult))),
  } as unknown as Redis;
}

describe('RedisHealthProbe', () => {
  it('returns up when ping returns PONG', async () => {
    const p = new RedisHealthProbe(makeRedis('PONG'));
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
  });

  it('returns down with errorSummary when ping returns unexpected value', async () => {
    const p = new RedisHealthProbe(makeRedis('NOPE'));
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/unexpected ping reply/);
  });

  it('returns down with truncated errorSummary when ping throws', async () => {
    const p = new RedisHealthProbe(makeRedis(new Error('word '.repeat(50))));
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
