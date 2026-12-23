import { Redis } from 'ioredis';
import { deleteTestRunEvents, useTestRedis } from './helpers/testRedis.js';

/** As a standard `.env` has them. */
const DEV = { REDIS_URL: process.env.REDIS_URL!.replace(/\/\d+$/, ''), RUN_EVENTS_STREAM_KEY: `kf:run-events:${process.pid}`, RUN_EVENTS_DLQ_STREAM_KEY: `kf:run-events:dlq:${process.pid}`, STREAM_REDIS_URL: 'redis://redis.invalid:6379' };

describe('the Redis of the tests (svc-022-03)', () => {
  it('is another one than that of the developer, whatever .env says', () => {
    const env: NodeJS.ProcessEnv = { ...DEV };
    useTestRedis(env, '3');
    expect(env).toMatchObject({
      REDIS_URL: `${DEV.REDIS_URL}/15`,
      STREAM_REDIS_URL: `${DEV.REDIS_URL}/15`,
      HEALTH_REDIS_URL: `${DEV.REDIS_URL}/15`,
      FANOUT_REDIS_URL: `${DEV.REDIS_URL}/15`,
      RUN_EVENTS_STREAM_KEY: 'kf:run-events:e2e-test:w3',
      RUN_EVENTS_DLQ_STREAM_KEY: 'kf:run-events:dlq:e2e-test:w3',
    });
    expect(process.env.REDIS_URL).toMatch(/\/15$/);
    expect(process.env.RUN_EVENTS_STREAM_KEY).toContain('e2e-test');
  });

  it('deletes nothing when the database or the keys are those of the developer', async () => {
    const redis = new Redis(process.env.REDIS_URL!);
    const dev = new Redis(DEV.REDIS_URL, { lazyConnect: true });
    try {
      await redis.set(DEV.RUN_EVENTS_STREAM_KEY, 'kept');
      await expect(deleteTestRunEvents(redis, DEV)).rejects.toThrow('Refusing to delete run events');
      await expect(redis.get(DEV.RUN_EVENTS_STREAM_KEY)).resolves.toBe('kept');
      await expect(deleteTestRunEvents(dev, process.env)).rejects.toThrow('Refusing to delete run events');
      expect(dev.status).toBe('wait'); // it did not even connect
    } finally {
      await redis.del(DEV.RUN_EVENTS_STREAM_KEY);
      redis.disconnect();
      dev.disconnect();
    }
  });
});
