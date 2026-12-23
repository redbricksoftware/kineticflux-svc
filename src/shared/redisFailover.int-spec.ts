/**
 * A failover in which the old primary stays reachable as a replica, with two real servers.
 * Needs Docker, nothing else.
 */
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { SwitchedRedis } from '../../test/helpers/switchedRedis.js';
import { bullRedisConnection, makeRedisClient } from './redisClientFactory.js';

describe('Redis clients after a change of roles (svc-918-01)', () => {
  let container: StartedTestContainer;
  let first: Redis;
  let second: Redis;
  let address: SwitchedRedis;
  let url: string;
  const before = process.env.REDIS_URL;

  beforeAll(async () => {
    container = await new GenericContainer('redis:7').withCommand(['sh', '-c', 'redis-server --port 6380 --protected-mode no & exec redis-server --port 6379']).withExposedPorts(6379, 6380).withStartupTimeout(60_000).start();
    const at = (port: number) => `redis://${container.getHost()}:${container.getMappedPort(port)}`;
    [first, second] = [new Redis(at(6379)), new Redis(at(6380))];
    address = new SwitchedRedis(new URL(at(6379)));
    url = await address.listen();
    process.env.REDIS_URL = url;
    /** What was the primary follows the other, and the name leads there from now on. Open connections stay. */
    failover = async () => {
      await first.replicaof('127.0.0.1', 6380);
      address.target = new URL(at(6380));
    };
  }, 120_000);
  let failover: () => Promise<void>;

  afterAll(async () => {
    if (before === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = before;
    first?.disconnect();
    second?.disconnect();
    address?.close();
    await container?.stop();
  });

  it('go to the new primary, and a worker of BullMQ goes on with its jobs', async () => {
    const client = makeRedisClient('test', url, { maxRetriesPerRequest: null });
    const connection = bullRedisConnection();
    const queue = new Queue('failover', { connection });
    const done: unknown[] = [];
    const worker = new Worker('failover', (job) => Promise.resolve(done.push(job.data)), { connection, drainDelay: 1 });
    worker.on('error', () => undefined);
    queue.on('error', () => undefined);
    const wait = async (n: number) => {
      for (let i = 0; i < 100 && done.length < n; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    try {
      await client.set('k', '1');
      await queue.add('job', 1);
      await wait(1);

      await failover();
      await expect(client.set('k', '2')).resolves.toBe('OK');
      expect(await second.get('k')).toBe('2');
      await queue.add('job', 2);
      await wait(2);
      expect(done).toEqual([1, 2]);
    } finally {
      await worker.close(true);
      await queue.close();
      client.disconnect();
    }
  }, 60_000);
});
