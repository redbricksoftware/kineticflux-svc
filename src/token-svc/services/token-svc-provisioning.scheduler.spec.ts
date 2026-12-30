import type { ConfigService } from '@nestjs/config';
import type { Organization } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { TokenSvcProvisioningScheduler } from './token-svc-provisioning.scheduler.js';
import type { ProvisionResult, TokenSvcProvisioningService } from './token-svc-provisioning.service.js';

/** The query itself is covered by token-svc-provisioning.int-spec.ts. */
function setup({ adminKey = 'key', acquire = () => Promise.resolve(true), results = [] as boolean[] } = {}) {
  const query = { getMany: jest.fn().mockResolvedValue(results.map((_, i) => ({ organizationId: String(i) }))) } as Record<string, jest.Mock>;
  for (const step of ['leftJoin', 'where', 'andWhere', 'orderBy', 'limit']) query[step] = jest.fn().mockReturnValue(query);
  const provisionOrg = jest.fn((org: Organization): Promise<ProvisionResult> => Promise.resolve({ done: results[Number(org.organizationId)] }));
  const release = jest.fn().mockResolvedValue(undefined);
  const scheduler = new TokenSvcProvisioningScheduler(
    { createQueryBuilder: () => query } as unknown as Repository<Organization>,
    { provisionOrg } as unknown as TokenSvcProvisioningService,
    { get: () => adminKey } as unknown as ConfigService,
    { acquire, release } as unknown as RedisLeaderLockService,
  );
  return { scheduler, query, provisionOrg, release };
}

/** Runs the job without waiting for real; says how long it took. */
async function finish(scheduler: TokenSvcProvisioningScheduler): Promise<number> {
  const started = Date.now();
  let ended: number | undefined;
  const run = scheduler.run().finally(() => (ended = Date.now()));
  while (ended === undefined) await jest.advanceTimersByTimeAsync(250);
  await run;
  return ended - started;
}

describe('TokenSvcProvisioningScheduler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('comes several times before usage gives up on an organization that token-svc does not know yet', () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', TokenSvcProvisioningScheduler.prototype.run)).toMatchObject({ cronTime: '0 */5 * * * *' });
  });

  it('goes on after an org that fails', async () => {
    const { scheduler, provisionOrg, release } = setup({ results: [false, true, false, false, true] });
    await finish(scheduler);
    expect(provisionOrg).toHaveBeenCalledTimes(5);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('stops when token-svc seems to be down', async () => {
    const { scheduler, provisionOrg } = setup({ results: [true, false, false, false, true] });
    await finish(scheduler);
    expect(provisionOrg).toHaveBeenCalledTimes(4);
  });

  it('waits as long as token-svc says and then goes on with the same org (svc-936-07)', async () => {
    const { scheduler, provisionOrg } = setup({ results: [true, true, true] });
    // More than in a row are allowed to fail.
    for (let i = 0; i < 4; i++) provisionOrg.mockResolvedValueOnce({ done: false, retryAfterMs: 2_000 });
    expect(await finish(scheduler)).toBeGreaterThanOrEqual(8_000);
    expect(provisionOrg.mock.calls.map(([org]) => org.organizationId)).toEqual(['0', '0', '0', '0', '0', '1', '2']);
  });

  it('leaves most of the rate limit of token-svc to others (svc-936-07)', async () => {
    const { scheduler } = setup({ results: Array.from({ length: 50 }, () => true) });
    // Each org is one request on the limit of 10 per second that the admin key has for all.
    expect(await finish(scheduler)).toBeGreaterThanOrEqual(10_000);
  });

  it('gives up when token-svc never lets it through', async () => {
    const { scheduler, provisionOrg } = setup({ results: [true, true, true, true] });
    provisionOrg.mockResolvedValue({ done: false, retryAfterMs: 3_600_000 });
    expect(await finish(scheduler)).toBeLessThan(20 * 60_000);
    expect(provisionOrg).toHaveBeenCalledTimes(18);
  });

  it.each([
    ['another replica has the lock', { acquire: () => Promise.resolve(false) }],
    ['Redis is down', { acquire: () => Promise.reject(new Error('down')) }],
    ['token-svc is not configured', { adminKey: '' }],
  ])('does nothing when %s', async (_what, options) => {
    const { scheduler, query, release } = setup({ results: [true], ...options });
    await finish(scheduler);
    expect(query.getMany).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('gives the lock back and does not throw when the query fails', async () => {
    const { scheduler, query, release } = setup();
    query.getMany.mockRejectedValue(new Error('db'));
    await expect(scheduler.run()).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
