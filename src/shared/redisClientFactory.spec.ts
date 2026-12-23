import { EventEmitter, once } from 'node:events';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { RedisConnection } from 'bullmq';
import type { Redis } from 'ioredis';
import { healthRedisUrl } from '../platform/health/healthRedis.provider.js';
import { fanoutRedisUrl } from './eventing/fanout.constants.js';
import { attachSampledErrorListener, bullRedisConnection, defaultRedisUrl, makeRedisClient, streamRedisUrl } from './redisClientFactory.js';

/**
 * RES-SVC-7. ~17 of svc's Redis clients had no `'error'` listener at all, so
 * ioredis' `silentEmit` fell back to `console.error("[ioredis] Unhandled error
 * event:", stack)` — roughly one full stack per client per reconnect attempt
 * (~2s), unsampled, for the whole outage.
 */
describe('attachSampledErrorListener', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  /** A bare EventEmitter is enough: only `.on('error')` is exercised. */
  function fakeClient(): Redis & EventEmitter {
    return new EventEmitter() as unknown as Redis & EventEmitter;
  }

  it('logs the first error immediately', () => {
    const client = fakeClient();
    attachSampledErrorListener(client, 'MY_CLIENT', 30_000);

    client.emit('error', new Error('ECONNREFUSED'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('MY_CLIENT'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('suppresses the flood within the interval, then reports the suppressed count', () => {
    jest.useFakeTimers();
    const client = fakeClient();
    attachSampledErrorListener(client, 'MY_CLIENT', 30_000);

    client.emit('error', new Error('ECONNREFUSED')); // logged
    for (let i = 0; i < 14; i++) {
      jest.advanceTimersByTime(2_000); // ioredis' reconnect cadence
      client.emit('error', new Error('ECONNREFUSED'));
    }
    expect(warn).toHaveBeenCalledTimes(1); // still inside the window

    jest.advanceTimersByTime(2_000); // now past 30s
    client.emit('error', new Error('ECONNREFUSED'));

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('14 further error(s) suppressed'));
  });

  it('resets the suppressed count after each log', () => {
    jest.useFakeTimers();
    const client = fakeClient();
    attachSampledErrorListener(client, 'MY_CLIENT', 1_000);

    client.emit('error', new Error('boom')); // logged
    client.emit('error', new Error('boom')); // suppressed
    jest.advanceTimersByTime(1_500);
    client.emit('error', new Error('boom')); // logged, reports 1 suppressed
    jest.advanceTimersByTime(1_500);
    client.emit('error', new Error('boom')); // logged, reports none

    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith(expect.not.stringContaining('suppressed'));
  });

  it('never lets an error escape as an unhandled EventEmitter event', () => {
    // An EventEmitter with no 'error' listener THROWS on emit. That this does
    // not throw is the whole point of attaching one.
    const client = fakeClient();
    attachSampledErrorListener(client, 'MY_CLIENT');
    expect(() => client.emit('error', new Error('boom'))).not.toThrow();
  });
});

/** Both ways to make a client: ours, and that of BullMQ. (svc-973-01) */
describe.each<[string, (url: string) => Redis]>([
  ['makeRedisClient', (url) => makeRedisClient('MY_CLIENT', url, { lazyConnect: true, retryStrategy: () => null })],
  [
    'the clients of BullMQ',
    (url) => {
      bullRedisConnection();
      return (RedisConnection.clientFactory as unknown as (options: object) => Redis)({ url, lazyConnect: true, retryStrategy: () => null });
    },
  ],
])('%s', (_name, make) => {
  it('refuses an address that ioredis would read differently, without showing it', () => {
    expect(() => make('redis://Geheim#Wort@redis.invalid')).toThrow(/^(?!.*Geheim).*is not a valid Redis address/i);
  });

  it('says which host it cannot reach, but not the password', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const client = make('redis://:Geheim@redis.invalid:1');
    const reported = new Promise<Error>((resolve) => client.on('error', resolve));
    await client.connect().catch(() => undefined);
    const error = await reported;
    client.disconnect();
    expect(error.message).toMatch(/(ENOTFOUND|EAI_AGAIN) redis\.invalid/);
    expect(inspect(error, { showHidden: true, depth: 9 })).not.toMatch(/geheim/i);
    warn.mockRestore();
  });

  // ioredis adds the command to the error, with all it was given: that of AUTH is the password.
  describe('a command that Redis refuses', () => {
    let server: Server;
    beforeEach(async () => {
      server = createServer((socket) => {
        socket.on('error', () => undefined);
        socket.on('data', (data) => {
          for (const command of data.toString().split(/(?=\*\d+\r\n)/)) {
            const name = command.split('\r\n')[2]?.toLowerCase();
            if (name === 'auth' || (name === 'hello' && /\bauth\b/i.test(command))) socket.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n');
            else if (name === 'hello') socket.write('%1\r\n$5\r\nproto\r\n:3\r\n');
            else if (name === 'set') socket.write('-OOM command not allowed\r\n');
            else if (name === 'info') socket.write('$9\r\nloading:0\r\n');
            else socket.write('+OK\r\n');
          }
        });
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
    });
    afterEach(() => server.close());

    it('does not show the password, to the listener or to whoever waits for a command (svc-975-01)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const client = make(`redis://user:Geheim@127.0.0.1:${(server.address() as AddressInfo).port}`);
      const reported = new Promise<Error>((resolve) => client.on('error', resolve));
      const waiting = client.get('key').catch((err: unknown) => err);
      const direct = await client.auth('user', 'Geheim').catch((err: unknown) => err);
      const errors = [await reported, await waiting, direct];
      client.disconnect();
      for (const error of errors) {
        expect(error).toMatchObject({ message: expect.stringContaining('WRONGPASS') as string });
        expect(inspect(error, { showHidden: true, depth: 9 })).not.toMatch(/geheim/i);
      }
      warn.mockRestore();
    });

    it('names the command, but not the value', async () => {
      const client = make(`redis://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const error: unknown = await client.set('key', 'Geheim').catch((err: unknown) => err);
      client.disconnect();
      expect(error).toMatchObject({ message: 'OOM command not allowed', command: { name: 'set' } });
      expect(inspect(error, { showHidden: true, depth: 9 })).not.toMatch(/geheim/i);
    });
  });
});

describe('redis url helpers', () => {
  const original = { redis: process.env.REDIS_URL, stream: process.env.STREAM_REDIS_URL };

  afterEach(() => {
    if (original.redis === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = original.redis;
    if (original.stream === undefined) delete process.env.STREAM_REDIS_URL;
    else process.env.STREAM_REDIS_URL = original.stream;
  });

  // `NAME=` in an env file is a blank value, and ioredis connects to localhost with it.
  it.each(['', '  '])('takes a blank value (%j) for unset, in every variable (svc-084-02)', (blank) => {
    const before = process.env.FANOUT_REDIS_URL;
    try {
      Object.assign(process.env, { REDIS_URL: 'redis://shared:6379', STREAM_REDIS_URL: blank, FANOUT_REDIS_URL: blank });
      expect([streamRedisUrl(), fanoutRedisUrl()]).toEqual(['redis://shared:6379', 'redis://shared:6379']);
      expect(healthRedisUrl({ get: () => blank, getOrThrow: () => 'redis://shared:6379' })).toBe('redis://shared:6379');
      expect(healthRedisUrl({ get: () => 'redis://health:6379', getOrThrow: () => 'redis://shared:6379' })).toBe('redis://health:6379');
    } finally {
      if (before === undefined) delete process.env.FANOUT_REDIS_URL;
      else process.env.FANOUT_REDIS_URL = before;
    }
  });

  it('defaults to localhost when REDIS_URL is unset', () => {
    delete process.env.REDIS_URL;
    expect(defaultRedisUrl()).toBe('redis://localhost:6379');
  });

  it('prefers STREAM_REDIS_URL, falling back to REDIS_URL so single-Redis deployments are unaffected', () => {
    process.env.REDIS_URL = 'redis://shared:6379';
    delete process.env.STREAM_REDIS_URL;
    expect(streamRedisUrl()).toBe('redis://shared:6379');

    process.env.STREAM_REDIS_URL = 'redis://streams:6379';
    expect(streamRedisUrl()).toBe('redis://streams:6379');
  });
});
