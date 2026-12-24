import net, { type AddressInfo } from 'node:net';
import { Queue, Worker } from 'bullmq';
import { AbstractConnector, type Redis, type RedisOptions } from 'ioredis';
import { ForgetfulRedis } from '../../test-support/forgetfulRedis.js';
import { LEAVE_REPLICA_EVERY_MS, UnclearOutcomeError } from './guardedRedis.js';
import { bullRedisConnection, makeRedisClient, REDIS_SOCKET_TIMEOUT_MS, WITHOUT_COMMAND_TIMEOUT } from './redisClientFactory.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a Redis connection that is lost with commands unanswered (runner-185-01)', () => {
  let server: ForgetfulRedis;
  let url: string;
  let client: Redis;
  /** A client or server that a failing test leaves open keeps jest from ending (runner-213-02). */
  const ends: (() => unknown)[] = [];
  const ended = <T extends Redis>(c: T): T => {
    ends.push(() => c.disconnect());
    return c;
  };
  beforeEach(async () => {
    server = new ForgetfulRedis();
    url = await server.listen();
    client = makeRedisClient('test', url, { ...WITHOUT_COMMAND_TIMEOUT, maxRetriesPerRequest: null, socketTimeout: 600 });
    await new Promise((resolve) => client.once('ready', resolve));
  });
  afterEach(async () => {
    for (const end of ends.splice(0)) end();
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

  /**
   * With a `commandTimeout`, ioredis's own CLIENT SETINFO of a lost connection times out
   * while the next one is being waited for. Without a ready check that made the client
   * "ready" with no connection, and it never made another one.
   */
  it('comes back by itself after a server that takes connections and drops them (svc-913-01)', async () => {
    const flapped = ended(makeRedisClient('test', url, { maxRetriesPerRequest: null, socketTimeout: 600, commandTimeout: 300, enableReadyCheck: false } as RedisOptions));
    await new Promise((resolve) => flapped.once('ready', resolve));
    server.flapping = true;
    server.dropConnections();
    await sleep(1_500);
    server.flapping = false;
    await sleep(2_200);
    await expect(flapped.incr('n')).resolves.toBe(1);
  });

  // Such a client re-sent the commands of its last connection into the same queue it took
  // them from, without an end: the event loop stood still and the heap grew by about
  // 100 MB a second until the process died.
  it('does not send for ever when a late handshake timeout meets the next connection', async () => {
    const silent = net.createServer((socket) => void socket.on('error', () => undefined));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    ends.push(() => silent.close());
    const { port } = silent.address() as AddressInfo;
    let connections = 0;
    /** The first connection is lost at once. The second one is lost after the first one's handshake timed out, and the third one takes long. */
    class Scripted extends AbstractConnector {
      constructor() {
        super(0);
      }
      connect(): Promise<net.Socket> {
        const n = ++connections;
        const lookup: net.LookupFunction = (_host, options, done) => void setTimeout(() => (options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)), n === 3 ? 1_000 : 0);
        const socket = net.connect({ port, host: 'redis.test', lookup });
        this.stream = socket;
        if (n < 3) socket.once('connect', () => setTimeout(() => socket.destroy(), n === 1 ? 0 : 230));
        return Promise.resolve(socket);
      }
    }
    const lost = ended(makeRedisClient('test', url, { Connector: Scripted, maxRetriesPerRequest: null, commandTimeout: 300, enableReadyCheck: false, retryStrategy: () => (connections === 1 ? 150 : 10) } as RedisOptions));
    let sent = 0;
    const send = lost.sendCommand.bind(lost);
    lost.sendCommand = (...args) => {
      // Ends the loop, or the test would never fail but take all memory.
      if (++sent > 10_000) return undefined;
      return send(...args);
    };
    await sleep(1_800);
    lost.disconnect();
    expect(connections).toBeGreaterThanOrEqual(3);
    expect(sent).toBeLessThan(100);
  });

  it('a command its caller has given up on is not run later, unless twice does no harm', async () => {
    const impatient = ended(makeRedisClient('test', url, { maxRetriesPerRequest: null, socketTimeout: 600, commandTimeout: 300, enableReadyCheck: false } as RedisOptions));
    await new Promise((resolve) => impatient.once('ready', resolve));
    server.flapping = true;
    server.dropConnections();
    await new Promise((resolve) => impatient.once('close', resolve));
    const told = await Promise.allSettled([impatient.incr('n'), impatient.publish('evict', 'k')]);
    expect(told.map((t) => t.status)).toEqual(['rejected', 'rejected']);
    server.flapping = false;
    await sleep(2_500);
    await impatient.get('k');
    expect([server.times('incr'), server.times('publish')]).toEqual([0, 1]);
  });

  // ioredis 5 sent some commands before it called the connection ready, and forgot them.
  it('a command waits for the connection to be ready, and is not forgotten when it never is', async () => {
    server.mute = ([n]) => n?.toLowerCase() === 'client';
    const early = ended(makeRedisClient('test', url, { maxRetriesPerRequest: null, commandTimeout: undefined, socketTimeout: 600, enableReadyCheck: false } as RedisOptions));
    const listener = ended(makeRedisClient('test', url, { maxRetriesPerRequest: null, commandTimeout: undefined, socketTimeout: 600, enableReadyCheck: false } as RedisOptions));
    await Promise.all([early, listener].map((c) => new Promise((resolve) => c.once('connect', resolve))));
    const channel = listener.subscribe('fanout');
    const eviction = early.publish('evict', 'k');
    const transaction = early.multi({ pipeline: false }).catch((e: Error) => e);
    await sleep(50);
    server.mute = () => false;
    server.dropConnections();
    await expect(Promise.all([channel, eviction])).resolves.toEqual([1, 1]);
    expect([server.times('publish'), server.times('subscribe')]).toEqual([1, 1]);
    await expect(transaction).resolves.toBe('OK');
  });

  // Sent before ioredis's INFO, it was confirmed, and gone with the connection after that.
  describe('a subscription made between "connect" and "ready" (runner-213-01, svc-932-01)', () => {
    const connected = async (options: RedisOptions = {}): Promise<Redis> => {
      const c = ended(makeRedisClient('test', url, { maxRetriesPerRequest: null, commandTimeout: undefined, socketTimeout: 600, ...options }));
      await new Promise((resolve) => c.once('connect', resolve));
      return c;
    };

    it('is sent once the connection is ready, and needs no other one', async () => {
      const before = server.connections;
      const c = await connected();
      await expect(c.subscribe('fanout')).resolves.toBe(1);
      await sleep(300);
      expect([server.connections - before, server.times('subscribe'), c.status]).toEqual([1, 1, 'ready']);
      const names = server.ran.map(([n]) => n?.toLowerCase());
      expect(names.lastIndexOf('info')).toBeLessThan(names.indexOf('subscribe'));
    });

    it.each<[string, RedisOptions, string]>([
      ['its commandTimeout', { commandTimeout: 300 }, 'Command timed out'],
      ['maxRetriesPerRequest', { maxRetriesPerRequest: 0 }, 'max retries per request'],
      ['the lack of an offline queue', { enableOfflineQueue: false }, "Stream isn't writeable"],
    ])('does not wait longer than %s allows', async (_name, options, message) => {
      server.mute = ([n]) => n?.toLowerCase() === 'client';
      const c = await connected(options);
      await expect(c.subscribe('fanout')).rejects.toThrow(message);
      expect(server.times('subscribe')).toBe(0);
    });

    it('ends with its client', async () => {
      server.mute = ([n]) => n?.toLowerCase() === 'client';
      const c = await connected();
      const channel = c.subscribe('fanout');
      c.disconnect();
      await expect(channel).rejects.toThrow('Connection is closed.');
    });
  });

  it('a command is given up after a while when there is no Redis, unless the client is made to wait', async () => {
    server.flapping = true;
    const [asked, blocking] = [ended(makeRedisClient('test', url)), ended(makeRedisClient('test', url, WITHOUT_COMMAND_TIMEOUT))];
    await expect(asked.get('k')).rejects.toThrow('Command timed out');
    const read = blocking.get('k');
    await expect(Promise.race([read, sleep(300).then(() => 'waits')])).resolves.toBe('waits');
    server.flapping = false;
    await expect(read).resolves.toBe('OK');
  });

  it('BullMQ sees a lost connection in it, and repeats what it can repeat itself', async () => {
    answersOnlyAfterReconnect('incr');
    await expect(client.incr('n')).rejects.toThrow('Connection is closed.');
  });

  // BullMQ duplicates the connection for its blocking reads.
  describe('that leads to a server which has become a replica (svc-918-01)', () => {
    it('is left with the first refused write, which is sent again if it may be repeated', async () => {
      server.isReplica = (connection) => connection === 1;
      const [set, incr] = await Promise.allSettled([client.set('k', '1'), client.incr('n')]);
      expect(set).toEqual({ status: 'fulfilled', value: 'OK' });
      expect(incr).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('READONLY') as string } });
      expect(server.connections).toBe(2);
      expect(await client.incr('n')).toBe(1);
      expect(server.connections).toBe(2);
    });

    it('is left once a second at most, and the caller hears of the refusal', async () => {
      server.isReplica = () => true;
      const until = Date.now() + 1_500;
      while (Date.now() < until) await expect(client.set('k', '1')).rejects.toThrow('READONLY');
      expect(server.connections).toBeGreaterThan(1);
      expect(server.connections).toBeLessThanOrEqual(3);
    });

    it('a write is sent again only once, also when each new connection takes long (runner-263-06)', async () => {
      const slow = ended(client.duplicate({ retryStrategy: () => LEAVE_REPLICA_EVERY_MS + 100 }));
      await new Promise((resolve) => slow.once('ready', resolve));
      // Its third connection leads to a primary, so that a client that goes on fails here instead of never ending.
      server.isReplica = (connection) => connection <= 3;
      await expect(slow.set('k', '1')).rejects.toThrow('READONLY');
      expect(server.times('set')).toBe(2);
    });

    it('a duplicate counts for itself', async () => {
      const second = ended(client.duplicate());
      await new Promise((resolve) => second.once('ready', resolve));
      expect(server.connections).toBe(2);
      server.isReplica = (connection) => connection <= 2;
      expect(await Promise.all([client.set('k', '1'), second.set('k', '1')])).toEqual(['OK', 'OK']);
      expect(server.connections).toBe(4);
    });
  });

  it('a duplicate has the same rules', async () => {
    const copy = ended(client.duplicate());
    copy.on('error', () => undefined);
    await new Promise((resolve) => copy.once('ready', resolve));
    answersOnlyAfterReconnect('incr');
    await expect(copy.incr('n')).rejects.toBeInstanceOf(UnclearOutcomeError);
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
    ends.push(() => void worker.close(true).catch(() => undefined));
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
    const raw = await queue.getBackend().client;
    ended(raw as unknown as Redis);
    expect((raw as unknown as { silenceLimitMs: number }).silenceLimitMs).toBe(REDIS_SOCKET_TIMEOUT_MS);
    answersOnlyAfterReconnect('incr');
    setTimeout(() => server.dropConnections(), 200);
    await expect((raw as unknown as Redis).incr('n')).rejects.toBeInstanceOf(UnclearOutcomeError);
    await queue.close();
  });
});
