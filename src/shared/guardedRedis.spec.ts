import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { ForgetfulRedis } from '../../test-support/forgetfulRedis.js';
import { UnclearOutcomeError } from './guardedRedis.js';
import { bullRedisConnection, makeRedisClient, REDIS_SOCKET_TIMEOUT_MS } from './redisClientFactory.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a Redis connection that is lost with commands unanswered (runner-185-01)', () => {
  let server: ForgetfulRedis;
  let url: string;
  let client: Redis;
  beforeEach(async () => {
    server = new ForgetfulRedis();
    url = await server.listen();
    client = makeRedisClient('test', url, { maxRetriesPerRequest: null, socketTimeout: 600 });
    await new Promise((resolve) => client.once('ready', resolve));
  });
  afterEach(async () => {
    client.disconnect();
    await server.close();
  });
  const answersOnlyAfterReconnect = (name: string): void => {
    let lost = false;
    server.mute = ([n]) => n?.toLowerCase() === name && !lost && (lost = true);
  };

  it.each<[string, () => Promise<unknown>]>([
    ['incr', () => client.incr('n')],
    ['xadd', () => client.xadd('s', '*', 'a', '1')],
    ['set', () => client.set('lock', 'me', 'EX', 60, 'NX')],
    ['eval', () => client.eval("return redis.call('INCR', KEYS[1])", 1, 'n')],
    ['somethingnew', () => client.call('somethingnew', 'a')],
  ])('%s is not run a second time; its caller learns that the outcome is unknown', async (name, send) => {
    answersOnlyAfterReconnect(name);
    await expect(send()).rejects.toBeInstanceOf(UnclearOutcomeError);
    expect(server.times(name)).toBe(1);
    await expect(client.set('k', '1')).resolves.toBe('OK');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['get', () => client.get('k')],
    ['getex', () => client.getex('k', 'EX', 60)],
    ['set', () => client.set('k', '1', 'EX', 60)],
    ['del', () => client.del('k')],
    ['publish', () => client.publish('run:1:cancel', '1')],
  ])('%s is sent again, because twice does the same as once', async (name, send) => {
    answersOnlyAfterReconnect(name);
    await send();
    expect(server.times(name)).toBe(2);
  });

  it('nothing of a transaction is sent again', async () => {
    answersOnlyAfterReconnect('exec');
    await expect(client.multi().set('a', '1').set('b', '1').exec()).rejects.toThrow();
    expect(server.times('multi')).toBe(1);
    expect(server.times('set')).toBe(2);
  });

  it('a command that never left is still sent once the connection is back', async () => {
    server.dropConnections();
    await new Promise((resolve) => client.once('close', resolve));
    await expect(client.incr('n')).resolves.toBe(1);
    expect(server.times('incr')).toBe(1);
  });

  it('BullMQ sees a lost connection in it, and repeats what it can repeat itself', async () => {
    answersOnlyAfterReconnect('incr');
    await expect(client.incr('n')).rejects.toThrow('Connection is closed.');
  });

  // BullMQ duplicates the connection for its blocking reads.
  it('a duplicate has the same rules', async () => {
    const copy = client.duplicate();
    copy.on('error', () => undefined);
    await new Promise((resolve) => copy.once('ready', resolve));
    answersOnlyAfterReconnect('incr');
    await expect(copy.incr('n')).rejects.toBeInstanceOf(UnclearOutcomeError);
    copy.disconnect();
  });

  it('our own process being busy is not taken for a dead server', async () => {
    const before = server.connections;
    // The answer cannot be read before the block ends, and by then the limit is long over.
    const answer = client.incr('n');
    await new Promise((resolve) => process.nextTick(resolve));
    const until = Date.now() + 2_000;
    while (Date.now() < until);
    await expect(answer).resolves.toBe(1);
    await sleep(300);
    expect(server.connections).toBe(before);
    expect(server.times('incr')).toBe(1);
  });

  it('an entry that carries an id is sent again: whoever reads it counts the id once', async () => {
    answersOnlyAfterReconnect('xadd');
    await client.xadd('s', '*', 'event', '{}', 'id', 'x');
    expect(server.times('xadd')).toBe(2);
  });

  it('knows the scripts of BullMQ by name: adding a run is repeated, taking a job is not', async () => {
    const queue = new Queue('q', { connection: client, skipVersionCheck: true });
    const worker = new Worker('q', () => Promise.resolve(), { connection: client, skipVersionCheck: true, autorun: false });
    await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);
    const scripts = client as unknown as Record<string, (args: unknown[]) => Promise<unknown>>;
    const names = Object.keys((client as unknown as { scriptsSet: object }).scriptsSet);
    const run = (name: string) => scripts[names.find((n) => n.startsWith(`${name}:`)) ?? ''](Array.from({ length: 20 }, () => 'x'));
    let lost = false;
    server.mute = ([n]) => /^eval/i.test(n ?? '') && !lost && (lost = true);
    await run('addStandardJob');
    lost = false;
    await expect(run('moveToActive')).rejects.toBeInstanceOf(UnclearOutcomeError);
    lost = false;
    await run('extendLocks');
    expect(server.ran.filter(([n]) => /^eval/i.test(n ?? '')).length).toBe(5);
    await worker.close(true);
    await queue.close();
  });

  it('the clients BullMQ makes from our options are of this kind, with a heartbeat', async () => {
    const queue = new Queue('q', { connection: { ...bullRedisConnection(), url }, skipVersionCheck: true });
    const raw = await queue.client;
    expect((raw as unknown as { silenceLimitMs: number }).silenceLimitMs).toBe(REDIS_SOCKET_TIMEOUT_MS);
    answersOnlyAfterReconnect('incr');
    setTimeout(() => server.dropConnections(), 200);
    await expect((raw as unknown as Redis).incr('n')).rejects.toBeInstanceOf(UnclearOutcomeError);
    await queue.close();
  });
});
