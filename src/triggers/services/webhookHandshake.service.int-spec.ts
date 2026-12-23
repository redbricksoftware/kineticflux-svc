import { config as loadEnv } from 'dotenv';
loadEnv();

import type { ConfigService } from '@nestjs/config';
import { uuidv7 } from '@kineticflux/shared-dto';
import { Redis } from 'ioredis';
import { HANDSHAKE_TTL_MS, MAX_HANDSHAKES, MAX_HANDSHAKES_PER_SENDER, WebhookHandshakeService } from './webhookHandshake.service.js';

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
      await service.keep(trigger, `token-${i}`, '192.0.2.1');
    }
    expect(await tokens()).toEqual(['token-7', 'token-6', 'token-5', 'token-4', 'token-3']);
    expect(MAX_HANDSHAKES_PER_SENDER).toBe(5);

    at(5 * 60_000 + HANDSHAKE_TTL_MS);
    expect(await tokens()).toEqual(['token-7', 'token-6']);
    expect(await tokens(new WebhookHandshakeService(redis, config('two')))).toEqual([]);
  });

  it('a token that comes again and again does not push the others out', async () => {
    await service.keep(trigger, 'the token of the vendor', '192.0.2.1');
    for (let i = 0; i < 2 * MAX_HANDSHAKES; i++) await service.keep(trigger, 'the token of a stranger', '192.0.2.2');
    expect(await tokens()).toEqual(['the token of a stranger', 'the token of the vendor']);
    expect((await redis.lrange(`kf:webhook:handshake:${trigger}`, 0, -1)).join()).not.toContain('stranger');
    expect(await redis.pttl(`kf:webhook:handshake:${trigger}`)).toBeGreaterThan(HANDSHAKE_TTL_MS - 60_000);
  });

  it.each([
    ['one address', () => '192.0.2.2'],
    ['one network of IPv6', (i: number) => `2001:db8:0:1::${i + 1}`],
  ])('different tokens of a stranger push out only their own: %s', async (_name, from) => {
    await service.keep(trigger, 'the token of the vendor', '192.0.2.1');
    for (let i = 0; i < 2 * MAX_HANDSHAKES; i++) await service.keep(trigger, `stranger-${i}`, from(i));
    expect(await tokens()).toEqual([...Array.from({ length: MAX_HANDSHAKES_PER_SENDER }, (_, i) => `stranger-${2 * MAX_HANDSHAKES - 1 - i}`), 'the token of the vendor']);
  });

  it('there is an end to them, whoever sends them', async () => {
    for (let i = 0; i < 2 * MAX_HANDSHAKES; i++) await service.keep(trigger, `token-${i}`, `192.0.2.${i}`);
    expect(await tokens()).toHaveLength(MAX_HANDSHAKES);
  });

  it('says when a token could not be kept, but not when the old ones could not be deleted', async () => {
    const down = new WebhookHandshakeService({ eval: () => Promise.reject(new Error('OOM')), del: () => Promise.reject(new Error('down')) } as unknown as Redis, config('one'));
    await expect(down.keep(trigger, 'x', null)).rejects.toThrow('OOM');
    await expect(down.forget(trigger)).resolves.toBeUndefined();
  });
});
