// svc/src/platform/health/services/healthRetentionPrune.cron.spec.ts
import type { Repository } from 'typeorm';
import type { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { HealthRetentionPruneCron } from './healthRetentionPrune.cron.js';

function makeLeaderLock(acquired: boolean): RedisLeaderLockService {
  return { acquire: jest.fn().mockResolvedValue(acquired) } as unknown as RedisLeaderLockService;
}

describe('HealthRetentionPruneCron', () => {
  it('deletes transitions older than 48h when leader lock is acquired', async () => {
    const exec = jest.fn().mockResolvedValue({ affected: 7 });
    const repo = { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as unknown as Repository<PlatformHealthTransition>;
    // svc-26-F2: pass a lock that returns true (this pod wins).
    const cron = new HealthRetentionPruneCron(repo, makeLeaderLock(true));
    await cron.run();
    expect(exec).toHaveBeenCalled();
  });

  it('skips the delete when another pod holds the leader lock', async () => {
    const exec = jest.fn();
    const repo = { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as unknown as Repository<PlatformHealthTransition>;
    // svc-26-F2: lock returns false — non-leader pod must not run the DELETE.
    const cron = new HealthRetentionPruneCron(repo, makeLeaderLock(false));
    await cron.run();
    expect(exec).not.toHaveBeenCalled();
  });

  it('skips the delete when the leader lock rejects (Redis outage)', async () => {
    const exec = jest.fn();
    const repo = { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as unknown as Repository<PlatformHealthTransition>;
    const lock = { acquire: jest.fn().mockRejectedValue(new Error('Redis down')) } as unknown as RedisLeaderLockService;
    const cron = new HealthRetentionPruneCron(repo, lock);
    await expect(cron.run()).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
  });
});
