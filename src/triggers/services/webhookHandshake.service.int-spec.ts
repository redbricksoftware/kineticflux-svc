import { config as loadEnv } from 'dotenv';
loadEnv();

import type { ConfigService } from '@nestjs/config';
import { uuidv7 } from '@kineticflux/shared-dto';
import { Redis } from 'ioredis';
import { HANDSHAKE_TTL_MS, MAX_HANDSHAKES, WebhookHandshakeService } from './webhookHandshake.service.js';

const config = (secret: string) => ({ getOrThrow: () => secret }) as unknown as ConfigService;

/** Real Redis: which tokens stay is what a Lua script does. */
describe('WebhookHandshakeService (runner-101-02, svc-1006-04)', () => {
  let redis: Redis;
  let service: WebhookHandshakeService;
  let trigger: string;
  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL!);
    service = new WebhookHandshakeService(redis, config('one'));
  });
  beforeEach(() => {
    trigger = uuidv7();
  });
  afterEach(async () => {
    jest.useRealTimers();
    await redis.del(`kf:webhook:handshake:${trigger}`);
  });
  afterAll(() => redis.quit());

  /** Only the clock: ioredis needs the rest. */
  const at = (now: number) => jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
  const tokens = async (of = service) => (await of.list(trigger)).map((h) => h.token);

  it('keeps only the newest ones, each for its own hour, and only for the server that has the key', async () => {
    for (let i = 0; i < 8; i++) {
      at(i * 60_000);
      await service.keep(trigger, `token-${i}`);
    }
    expect(await tokens()).toEqual(['token-7', 'token-6', 'token-5', 'token-4', 'token-3']);
    expect(MAX_HANDSHAKES).toBe(5);

    at(5 * 60_000 + HANDSHAKE_TTL_MS);
    expect(await tokens()).toEqual(['token-7', 'token-6']);
    expect(await tokens(new WebhookHandshakeService(redis, config('two')))).toEqual([]);
  });

  it('a token that comes again and again does not push the others out', async () => {
    await service.keep(trigger, 'the token of the vendor');
    for (let i = 0; i < 2 * MAX_HANDSHAKES; i++) await service.keep(trigger, 'the token of a stranger');
    expect(await tokens()).toEqual(['the token of a stranger', 'the token of the vendor']);
    expect((await redis.lrange(`kf:webhook:handshake:${trigger}`, 0, -1)).join()).not.toContain('stranger');
    expect(await redis.pttl(`kf:webhook:handshake:${trigger}`)).toBeGreaterThan(HANDSHAKE_TTL_MS - 60_000);
  });

  it('says when a token could not be kept, but not when the old ones could not be deleted', async () => {
    const down = new WebhookHandshakeService({ eval: () => Promise.reject(new Error('OOM')), del: () => Promise.reject(new Error('down')) } as unknown as Redis, config('one'));
    await expect(down.keep(trigger, 'x')).rejects.toThrow('OOM');
    await expect(down.forget(trigger)).resolves.toBeUndefined();
  });
});
