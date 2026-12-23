/**
 * `RunTerminalWaiter` on the client that production gives it and a real Redis: the message
 * wakes it before its first poll (1 s), also when the connection was lost while it came up.
 * Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events/keys';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { runSubscribeRedisProvider, type RunSubscribeRedisFactory } from '../redis/runSubscribe.provider.js';
import { RunTerminalWaiter } from './runTerminalWaiter.service.js';

describe('RunTerminalWaiter (real Redis)', () => {
  const streamUrl = process.env.STREAM_REDIS_URL;
  let direct: Redis;
  beforeAll(() => {
    process.env.STREAM_REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
    direct = new Redis(process.env.STREAM_REDIS_URL);
  });
  afterAll(() => {
    direct.disconnect();
    if (streamUrl === undefined) delete process.env.STREAM_REDIS_URL;
    else process.env.STREAM_REDIS_URL = streamUrl;
  });

  it.each([
    ['its first connection', 0],
    ['a connection that was lost twice before it was ready', 2],
  ])('is woken by the message on %s', async (_name, losses) => {
    let status = RunStatusENUM.RUNNING;
    const query = { select: () => query, addSelect: () => query, where: () => query, andWhere: () => query, getOne: () => Promise.resolve({ status, result: { n: 1 }, error: null }) };
    const make = (runSubscribeRedisProvider as unknown as { useFactory: () => RunSubscribeRedisFactory }).useFactory();
    let used!: Redis;
    const waiter = new RunTerminalWaiter({ createQueryBuilder: () => query } as never, () => {
      used = make();
      let left = losses;
      used.on('connect', () => {
        if (left-- > 0) used.stream.destroy();
      });
      return used;
    });
    const channel = runEventsChannel(randomUUID());
    const runId = channel.slice(runEventsChannel('').length);

    const startedAt = Date.now();
    const outcome = waiter.waitForTerminal(runId, 'org', 10_000);
    const receivers = async (): Promise<number> => Number((await direct.pubsub('NUMSUB', channel))[1]);
    while ((await receivers()) === 0 && Date.now() - startedAt < 5_000) await new Promise((r) => setTimeout(r, 5));
    status = RunStatusENUM.SUCCEEDED;
    expect(await direct.publish(channel, JSON.stringify({ type: 'run-finished' }))).toBe(1);
    await expect(outcome).resolves.toEqual({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { n: 1 }, error: null });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(used.status).toBe('end');
  });
});
