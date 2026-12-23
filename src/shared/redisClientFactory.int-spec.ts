/**
 * A Redis connection that is lost without a FIN or RST (dropped NAT entry, failed-over
 * host) stays "ready" and never answers again. The clients have to notice by themselves.
 * Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';
import { startFreezeProxy, type FreezeProxy } from '../../test-support/freezeProxy.js';
import { bullRedisConnection, makeRedisClient, REDIS_SOCKET_TIMEOUT_MS, STREAM_REDIS_SOCKET_TIMEOUT_MS, WITHOUT_COMMAND_TIMEOUT } from './redisClientFactory.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function within<T>(ms: number, what: Promise<T>): Promise<T | 'NEVER'> {
  let timer!: ReturnType<typeof setTimeout>;
  const never = new Promise<'NEVER'>((resolve) => (timer = setTimeout(resolve, ms, 'NEVER')));
  return Promise.race([what, never]).finally(() => clearTimeout(timer));
}

describe('Redis clients after their connection froze — integration', () => {
  const target = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
  let proxy: FreezeProxy;
  let url: string;
  let direct: Redis;
  let key: string;
  const open: Redis[] = [];
  const client = (options: RedisOptions = {}): Redis => {
    const c = makeRedisClient('test', url, { ...WITHOUT_COMMAND_TIMEOUT, maxRetriesPerRequest: null, ...options });
    open.push(c);
    return c;
  };

  beforeAll(() => {
    direct = new Redis(target.href);
  });
  afterAll(() => direct.disconnect());
  beforeEach(async () => {
    proxy = await startFreezeProxy(target.hostname, Number(target.port || 6379));
    url = `redis://127.0.0.1:${proxy.port}`;
    key = `kf-test:${randomUUID()}`;
  });
  afterEach(async () => {
    for (const c of open.splice(0)) c.disconnect();
    await proxy.close();
    await direct.del(key);
  });

  it('gives every client a limit that is longer than its longest blocking read', () => {
    // BullMQ blocks for 10 s at most, the run-events readers for 30 s (browser streams).
    expect(client()).toMatchObject({ silenceLimitMs: REDIS_SOCKET_TIMEOUT_MS });
    expect(bullRedisConnection().socketTimeout).toBe(REDIS_SOCKET_TIMEOUT_MS);
    expect(REDIS_SOCKET_TIMEOUT_MS).toBeGreaterThan(10_000 + 5_000);
    expect(STREAM_REDIS_SOCKET_TIMEOUT_MS).toBeGreaterThan(30_000 + 5_000);
  });

  it('a command client answers again, although its own commands time out first', async () => {
    const c = client({ commandTimeout: 300, socketTimeout: 1_000 });
    await c.set(key, '1');
    proxy.freezeOpenConnections();
    await expect(c.get(key)).rejects.toThrow('Command timed out');
    await sleep(1_500);
    expect(await within(2_000, c.get(key))).toBe('1');
  });

  it('a blocking read is not cut off, and reads again after a freeze', async () => {
    const c = client({ socketTimeout: 1_500 });
    const closed = jest.fn();
    c.on('close', closed);
    for (let i = 0; i < 3; i++) expect(await c.xread('BLOCK', 1_000, 'STREAMS', key, '$')).toBeNull();
    expect(closed).not.toHaveBeenCalled();

    const read = c.xread('BLOCK', 1_000, 'STREAMS', key, '0');
    proxy.freezeOpenConnections();
    await direct.xadd(key, '*', 'a', '1');
    expect(await within(4_000, read)).toEqual([[key, [[expect.any(String), ['a', '1']]]]]);
  });

  // Otherwise the time only starts with its next use, and that command is lost to the wait.
  it('a client that was idle has recovered before it is used again', async () => {
    const c = makeRedisClient('test', url, { maxRetriesPerRequest: null, commandTimeout: 300, socketTimeout: 1_000 }, 500);
    open.push(c);
    await c.set(key, '1');
    proxy.freezeOpenConnections();
    await sleep(2_500);
    expect(await c.get(key)).toBe('1');
  });

  // A subscriber sends nothing after its SUBSCRIBE, so nothing would ever be missing.
  it('an idle subscriber receives again after a freeze', async () => {
    const c = makeRedisClient('test', url, { maxRetriesPerRequest: null, socketTimeout: 1_000 }, 500);
    open.push(c);
    const messages: string[] = [];
    c.on('message', (_ch, m) => messages.push(m));
    await c.subscribe(key);
    await direct.publish(key, 'before');
    await sleep(1_200); // some heartbeats: they must not be taken for messages
    proxy.freezeOpenConnections();
    await sleep(3_000);
    await direct.publish(key, 'after');
    await sleep(200);
    expect(messages).toEqual(['before', 'after']);
  });

  // Sent before ioredis's INFO, it was confirmed, and gone with the connection after that.
  // The runner has the same tests: tests/integration/subscriptions.integration.test.ts.
  describe('subscriptions of a connection that is coming up (svc-932-01)', () => {
    const ROUNDS = 10;
    const once = (c: Redis, event: 'connect' | 'ready'): Promise<void> => new Promise((resolve) => void c.once(event as 'ready', () => resolve()));
    const subscriber = (): Redis => client({ retryStrategy: () => 20 });

    it.each([
      ['its first connection', false],
      ['a new connection after a loss', true],
    ])('a channel subscribed between "connect" and "ready" of %s has its receiver', async (_name, again) => {
      const received: number[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        const c = subscriber();
        if (again) {
          await c.subscribe('before');
          c.stream.destroy();
        }
        await once(c, 'connect');
        const confirmed = c.subscribe(`${key}:${i}`);
        await once(c, 'ready');
        await confirmed;
        await sleep(50);
        received.push(await direct.publish(`${key}:${i}`, '1'));
      }
      expect(received).toEqual(Array.from({ length: ROUNDS }, () => 1));
    });

    it('holds for patterns and shard channels, too', async () => {
      const c = subscriber();
      await once(c, 'connect');
      const confirmed = Promise.all([c.psubscribe(`${key}:*`), c.ssubscribe(key)]);
      await once(c, 'ready');
      await confirmed;
      await sleep(50);
      expect([await direct.publish(`${key}:a`, '1'), await direct.spublish(key, '1')]).toEqual([1, 1]);
    });

    // ioredis subscribes the channels of the lost connection again when it is ready.
    it('a channel given up between "connect" and "ready" does not come back', async () => {
      const c = subscriber();
      const [kept, gone] = [`${key}:kept`, `${key}:gone`];
      await c.subscribe(kept, gone);
      c.stream.destroy();
      await once(c, 'connect');
      const given = c.unsubscribe(gone);
      await once(c, 'ready');
      await given;
      await sleep(50);
      expect([await direct.publish(kept, '1'), await direct.publish(gone, '1')]).toEqual([1, 0]);
    });

    it('a subscription waits through further losses, and its order is kept', async () => {
      const c = subscriber();
      let losses = 0;
      c.on('connect', () => {
        if (losses++ < 3) c.stream.destroy();
      });
      await once(c, 'connect');
      await Promise.all([c.subscribe(`${key}:a`), c.subscribe(`${key}:b`), c.unsubscribe(`${key}:a`)]);
      await sleep(50);
      expect(losses).toBe(4);
      expect([await direct.publish(`${key}:a`, '1'), await direct.publish(`${key}:b`, '1')]).toEqual([0, 1]);
    });
  });

  it('BullMQ takes and adds jobs again, with the options svc uses', async () => {
    const connection = { ...bullRedisConnection(), url };
    const name = `freeze-${randomUUID()}`;
    const done: string[] = [];
    const queue = new Queue(name, { connection });
    const worker = new Worker(name, (job) => Promise.resolve(done.push(job.name)), { connection });
    queue.on('error', () => undefined);
    worker.on('error', () => undefined);
    try {
      await queue.add('before', {});
      await sleep(1_000);
      proxy.freezeOpenConnections();
      const added = queue.add('after', {});
      expect(
        await within(
          REDIS_SOCKET_TIMEOUT_MS * 2 + 5_000,
          added.then(() => 'added'),
        ),
      ).toBe('added');
      for (let i = 0; i < 100 && done.length < 2; i++) await sleep(500);
      expect(done).toEqual(['before', 'after']);
    } finally {
      await worker.close(true);
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
    }
  }, 120_000);
});
