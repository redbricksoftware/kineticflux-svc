import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { connectorRefreshLeaseKey } from './refreshLease.constants.js';
import { ConnectorRefreshLeaseService } from './refreshLease.service.js';

/** The scripts of the lease on a real Redis, which the unit spec only imitates. */
describe('ConnectorRefreshLeaseService on Redis', () => {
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

  it('an edit that waits goes before the runs that wait, and leaves nothing behind (svc-1016-05)', async () => {
    const lease = new ConnectorRefreshLeaseService(redis);
    const order: string[] = [];
    let finish!: () => void;
    const first = lease.runExclusive('ref', () => new Promise<void>((resolve) => (finish = resolve)));
    const marked = async () => (await redis.exists(`${connectorRefreshLeaseKey('ref')}:edit`)) === 1;
    while (!finish) await new Promise((r) => setTimeout(r, 5));
    const run = () => lease.runExclusive('ref', () => Promise.resolve(void order.push('run')));
    const runs = [run(), run()];
    const edit = lease.runEdit('ref', () => Promise.resolve(void order.push('edit')));
    while (!(await marked())) await new Promise((r) => setTimeout(r, 5));
    finish();
    await Promise.all([first, edit, ...runs]);
    expect(order).toEqual(['edit', 'run', 'run']);
    expect(await redis.keys('*ref*')).toEqual([]);
  });
});
