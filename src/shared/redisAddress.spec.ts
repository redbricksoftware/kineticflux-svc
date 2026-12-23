import { inspect } from 'node:util';
import { redisAddress } from './redisAddress.js';

describe('redisAddress', () => {
  it.each([
    ['redis://localhost:6379', 'redis://localhost:6379'],
    ['  redis://redis.invalid \n', 'redis://redis.invalid'],
    ['REDISS://default:p%23w%2F%3F%40@redis.invalid:6380/2?family=6', 'rediss://default:p%23w%2F%3F%40@redis.invalid:6380/2?family=6'],
    ['redis://:pw@[::1]:6379/', 'redis://:pw@[::1]:6379/'],
  ])('takes %s', (address, clean) => {
    expect(redisAddress(address, 'REDIS_URL')).toBe(clean);
  });

  // ioredis takes a part of the password for the host of some of these, and logs it. (svc-973-01)
  it.each([
    'default:Geheim#Wort@redis.invalid:6379',
    'default:Geheim@redis.invalid:6379',
    'redis://Geheim#Wort@redis.invalid',
    'redis://Geheim/Wort@redis.invalid',
    'redis://Geheim?Wort@redis.invalid',
    'redis://:Geheim/Wort@redis.invalid:6379',
    'redis://:Geheim%zz@redis.invalid',
    'redis://Geheim%zz:pw@redis.invalid',
    'redis://redis.invalid#Geheim',
    'http://:Geheim@redis.invalid',
    'redis:Geheim',
    'redis:///Geheim',
    '//:Geheim@redis.invalid',
    '',
  ])('names the variable of %s, and does not show it', (address) => {
    let error: unknown;
    try {
      redisAddress(address, 'STREAM_REDIS_URL');
    } catch (err) {
      error = err;
    }
    expect((error as Error | undefined)?.message).toMatch(/^STREAM_REDIS_URL is not a valid Redis address/);
    expect(inspect(error, { showHidden: true })).not.toMatch(/Geheim|Wort/i);
  });
});
