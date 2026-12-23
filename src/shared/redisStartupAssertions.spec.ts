import { assertRedisNotPublic } from './redisStartupAssertions.js';

describe('assertRedisNotPublic', () => {
  const saved = { ...process.env };
  const start = (env: Record<string, string>): void => {
    Object.assign(process.env, { NODE_ENV: 'production', REDIS_URL: 'redis://redis.invalid:6379', ...env });
    assertRedisNotPublic();
  };
  beforeEach(() => {
    delete process.env.HEALTH_REDIS_URL;
    delete process.env.FANOUT_REDIS_URL;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it.each(['HEALTH_REDIS_URL', 'FANOUT_REDIS_URL'])('takes a %s of only spaces for one that is not set, as its user does (svc-961-03)', (name) => {
    expect(() => start({ [name]: '  ' })).not.toThrow();
  });

  it.each(['REDIS_URL', 'HEALTH_REDIS_URL', 'FANOUT_REDIS_URL'])('refuses a %s that is open to everybody, but not on the computer of a developer', (name) => {
    expect(() => start({ [name]: ' redis://0.0.0.0:6379' })).toThrow('publicly bound');
    expect(() => start({ [name]: 'redis://0.0.0.0:6379', NODE_ENV: 'development' })).not.toThrow();
  });
});
