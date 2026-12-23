import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import type { SecretRefService } from '../../../secretRefs/services/secretRef.service.js';
import { RotatedSecretStore } from './rotatedSecret.store.js';

/** With a real Redis, which the unit spec only imitates: the script that deletes a copy (svc-921-05, svc-934-02). */
describe('RotatedSecretStore on Redis', () => {
  let container: StartedTestContainer;
  let redis: Redis;
  beforeAll(async () => {
    container = await new GenericContainer('redis:7').withExposedPorts(6379).start();
    redis = new Redis(container.getMappedPort(6379), container.getHost());
  }, 120_000);
  afterAll(async () => {
    redis.disconnect();
    await container.stop();
  });

  it.each([true, false])('deletes its own copy after the write, but not one that another server has made meanwhile (there is one: %s)', async (another) => {
    const during = async () => {
      const [key] = await redis.keys('*ref*');
      expect(key).toBeDefined();
      if (another) await redis.set(key, 'of the other server');
    };
    const store = new RotatedSecretStore(redis, { update: during } as unknown as SecretRefService);
    await store.save('org', 'ref', 'T1', 'T2', 'system', () => Promise.resolve(true));
    const keys = await redis.keys('*ref*');
    expect(await Promise.all(keys.map((key) => redis.get(key)))).toEqual(another ? ['of the other server'] : []);
    await redis.flushall();
  });
});
