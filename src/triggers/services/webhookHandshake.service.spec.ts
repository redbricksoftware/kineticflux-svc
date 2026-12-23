import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { HANDSHAKE_TTL_MS, MAX_HANDSHAKES, WebhookHandshakeService } from './webhookHandshake.service.js';

/** The commands that the service uses, over a list in memory. Real Redis: test/triggers/webhooks.e2e-spec.ts. */
function fakeRedis() {
  let list: string[] = [];
  const multi = {
    lpush: (_k: string, v: string) => (list.unshift(v), multi),
    ltrim: (_k: string, from: number, to: number) => ((list = list.slice(from, to + 1)), multi),
    pexpire: () => multi,
    exec: jest.fn(() => Promise.resolve([[null, 1]] as [Error | null, unknown][])),
  };
  return { multi: () => multi, exec: multi.exec, lrange: () => Promise.resolve(list), del: jest.fn(() => Promise.reject(new Error('down'))) };
}
const config = (secret: string) => ({ getOrThrow: () => secret }) as unknown as ConfigService;

describe('WebhookHandshakeService (runner-101-02)', () => {
  const redis = fakeRedis();
  const service = new WebhookHandshakeService(redis as unknown as Redis, config('one'));
  afterEach(() => jest.useRealTimers());

  it('keeps only the newest ones, each for its own hour, and only for the server that has the key', async () => {
    jest.useFakeTimers({ now: 0 });
    for (let i = 0; i < 8; i++) {
      jest.setSystemTime(i * 60_000);
      await service.keep('t', `token-${i}`);
    }
    expect((await service.list('t')).map((h) => h.token)).toEqual(['token-7', 'token-6', 'token-5', 'token-4', 'token-3']);
    expect(MAX_HANDSHAKES).toBe(5);

    jest.setSystemTime(5 * 60_000 + HANDSHAKE_TTL_MS);
    expect((await service.list('t')).map((h) => h.token)).toEqual(['token-7', 'token-6']);
    expect(await new WebhookHandshakeService(redis as unknown as Redis, config('two')).list('t')).toEqual([]);
  });

  it('says when a token could not be kept, but not when the old ones could not be deleted', async () => {
    redis.exec.mockResolvedValueOnce([[new Error('OOM'), null]]);
    await expect(service.keep('t', 'x')).rejects.toThrow('OOM');
    await expect(service.forget('t')).resolves.toBeUndefined();
  });
});
