/**
 * The reads that are limited by size, on a real Redis: they are Lua scripts.
 *
 * Needs Docker. Run via `npm run test:int`.
 */
import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { entriesOf, READ_BYTES, type StreamEntry, xack, xpending, xrangeWithin, xreadgroupWithin, xreadWithin } from './redisStreamHelpers.js';

const KEY = 'events';
const LARGE = 'x'.repeat(3 * 1024 * 1024);

let container: StartedTestContainer;
let redis: Redis;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis(`redis://${container.getHost()}:${container.getMappedPort(6379)}`);
}, 180_000);
afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
}, 60_000);
beforeEach(async () => {
  await redis.flushall();
  await redis.xgroup('CREATE', KEY, 'g', '$', 'MKSTREAM');
});

const add = async (n: number, event = 'small'): Promise<string[]> => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await redis.xadd(KEY, '*', 'event', event))!);
  return ids;
};
const idsOf = (entries: StreamEntry[]): string[] => entries.map(([id]) => id);
const readGroup = (blockMs = 50) =>
  xreadgroupWithin(redis, 'g', 'c', KEY, 100, blockMs, (err) => {
    throw err;
  });

describe('xreadgroupWithin', () => {
  it('takes what is there up to the count, in order', async () => {
    const ids = await add(150);
    const first = await readGroup();
    expect(first[0]).toEqual([ids[0], ['event', 'small']]);
    expect(idsOf(first)).toEqual(ids.slice(0, 100));
    expect(idsOf(await readGroup())).toEqual(ids.slice(100));
    expect(await readGroup()).toEqual([]);
  });

  it('stops at the size, and neither loses nor doubles an entry', async () => {
    const ids = [...(await add(4, LARGE)), ...(await add(3)), ...(await add(4, LARGE))];
    const seen: string[] = [];
    let reads = 0;
    for (let batch = await readGroup(); batch.length > 0; batch = await readGroup(), reads++) {
      const bytes = batch.reduce((n, [, fields]) => n + fields[1].length, 0);
      expect(bytes).toBeLessThan(READ_BYTES + LARGE.length);
      seen.push(...idsOf(batch));
      await xack(redis, KEY, 'g', ...idsOf(batch));
    }
    expect(seen).toEqual(ids);
    expect(reads).toBeGreaterThan(2);
    expect(await xpending(redis, KEY, 'g', '-', '+', 10)).toEqual([]);
  });

  it('delivers the first one when the rest cannot be read, and leaves no gap', async () => {
    const ids = await add(3);
    const failing = Object.assign(Object.create(redis) as Redis, { eval: () => Promise.reject(new Error('down')) });
    const failures: string[] = [];
    expect(idsOf(await xreadgroupWithin(failing, 'g', 'c', KEY, 100, 50, (err) => failures.push(err.message)))).toEqual([ids[0]]);
    expect(failures).toEqual(['down']);
    expect(idsOf(await readGroup())).toEqual(ids.slice(1));
  });

  it('says that the group is gone', async () => {
    await redis.del(KEY);
    await expect(readGroup()).rejects.toThrow('NOGROUP');
  });
});

it('xrangeWithin goes through the stream page by page', async () => {
  const ids = [...(await add(4, LARGE)), ...(await add(5))];
  const seen: string[] = [];
  let cursor = '0';
  for (let more = true; more;) {
    const page = await xrangeWithin(redis, KEY, cursor, 4);
    ({ more } = page);
    seen.push(...idsOf(page.entries));
    cursor = seen.at(-1)!;
  }
  expect(seen).toEqual(ids);
  expect(await xrangeWithin(redis, KEY, cursor, 4)).toEqual({ entries: [], more: false });
});

it('xreadWithin waits for the first and then takes the rest', async () => {
  const [before] = await add(1);
  expect(await xreadWithin(redis, KEY, before, 200, 20)).toEqual([]);
  const ids = await add(5);
  expect(idsOf(await xreadWithin(redis, KEY, before, 200, 20))).toEqual(ids);
  await add(5, LARGE);
  expect(await xreadWithin(redis, KEY, ids[4], 200, 20)).toHaveLength(3);
});

it('entriesOf finds entries by their ids, a part at a time', async () => {
  const ids = await add(5, LARGE);
  await redis.xdel(KEY, ids[1]);
  const parts: string[][] = [];
  for await (const part of entriesOf(redis, KEY, ids)) parts.push(idsOf(part));
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.flat()).toEqual([ids[0], ids[2], ids[3], ids[4]]);
});
