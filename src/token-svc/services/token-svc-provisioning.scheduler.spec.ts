import type { ConfigService } from '@nestjs/config';
import type { Organization } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { TokenSvcProvisioningScheduler } from './token-svc-provisioning.scheduler.js';
import type { TokenSvcProvisioningService } from './token-svc-provisioning.service.js';

/** The query itself is covered by token-svc-provisioning.int-spec.ts. */
function setup({ adminKey = 'key', acquire = () => Promise.resolve(true), results = [] as boolean[] } = {}) {
  const query = { getMany: jest.fn().mockResolvedValue(results.map((_, i) => ({ organizationId: String(i) }))) } as Record<string, jest.Mock>;
  for (const step of ['leftJoin', 'where', 'andWhere', 'orderBy', 'limit']) query[step] = jest.fn().mockReturnValue(query);
  const provisionOrg = jest.fn((org: Organization) => Promise.resolve(results[Number(org.organizationId)]));
  const release = jest.fn().mockResolvedValue(undefined);
  const scheduler = new TokenSvcProvisioningScheduler(
    { createQueryBuilder: () => query } as unknown as Repository<Organization>,
    { provisionOrg } as unknown as TokenSvcProvisioningService,
    { get: () => adminKey } as unknown as ConfigService,
    { acquire, release } as unknown as RedisLeaderLockService,
  );
  return { scheduler, query, provisionOrg, release };
}

describe('TokenSvcProvisioningScheduler', () => {
  it('goes on after an org that fails', async () => {
    const { scheduler, provisionOrg, release } = setup({ results: [false, true, false, false, true] });
    await scheduler.run();
    expect(provisionOrg).toHaveBeenCalledTimes(5);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('stops when token-svc seems to be down', async () => {
    const { scheduler, provisionOrg } = setup({ results: [true, false, false, false, true] });
    await scheduler.run();
    expect(provisionOrg).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['another replica has the lock', { acquire: () => Promise.resolve(false) }],
    ['Redis is down', { acquire: () => Promise.reject(new Error('down')) }],
    ['token-svc is not configured', { adminKey: '' }],
  ])('does nothing when %s', async (_what, options) => {
    const { scheduler, query, release } = setup({ results: [true], ...options });
    await scheduler.run();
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
