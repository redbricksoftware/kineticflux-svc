import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { assertRedisNotPublic } from './redisStartupAssertions.js';

const SRC = join(import.meta.dirname, '..');

describe('assertRedisNotPublic', () => {
  const saved = { ...process.env };
  const start = (env: Record<string, string>): void => {
    Object.assign(process.env, { NODE_ENV: 'production', REDIS_URL: 'redis://redis.invalid:6379', ...env });
    assertRedisNotPublic();
  };
  beforeEach(() => {
    delete process.env.HEALTH_REDIS_URL;
    delete process.env.FANOUT_REDIS_URL;
    delete process.env.STREAM_REDIS_URL;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it.each(['HEALTH_REDIS_URL', 'FANOUT_REDIS_URL', 'STREAM_REDIS_URL'])('takes a %s of only spaces for one that is not set, as its user does (svc-961-03)', (name) => {
    expect(() => start({ [name]: '  ' })).not.toThrow();
  });

  const read = new Set(
    globSync('**/*.ts', { cwd: SRC })
      .filter((file) => !file.endsWith('spec.ts'))
      .flatMap((file) => readFileSync(join(SRC, file), 'utf8').match(/\b(?:[A-Z]+_)*REDIS_URL\b/g) ?? []),
  );

  it('there are four of them in the source (svc-961-04)', () => {
    expect([...read].sort()).toEqual(['FANOUT_REDIS_URL', 'HEALTH_REDIS_URL', 'REDIS_URL', 'STREAM_REDIS_URL']);
  });

  it.each([...read])('refuses a %s that is open to everybody, but not on the computer of a developer', (name) => {
    expect(() => start({ [name]: ' redis://0.0.0.0:6379' })).toThrow('publicly bound');
    expect(() => start({ [name]: 'redis://0.0.0.0:6379', NODE_ENV: 'development' })).not.toThrow();
  });

  it.each([...read])('refuses a %s that ioredis would read differently, on the computer of a developer as well (svc-973-01)', (name) => {
    expect(() => start({ [name]: 'default:pass#word@redis.invalid:6379', NODE_ENV: 'development' })).toThrow(`${name} is not a valid Redis address`);
  });

  it.each([...read])('names a %s that is no address and does not show it, because the password is in it (svc-961-04)', (name) => {
    let error: unknown;
    try {
      start({ [name]: 'redis://:pass#word@redis.invalid:6379' });
    } catch (err) {
      error = err;
    }
    expect((error as Error).message).toContain(name);
    expect(inspect(error, { showHidden: true })).not.toMatch(/pass#|#?word@/);
  });
});
