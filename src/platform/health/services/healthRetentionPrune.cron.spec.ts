// svc/src/platform/health/services/healthRetentionPrune.cron.spec.ts
import type { Repository } from 'typeorm';
import type { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { HealthRetentionPruneCron } from './healthRetentionPrune.cron.js';

function makeRepo(exec = jest.fn().mockResolvedValue({ affected: 0 })): Repository<PlatformHealthTransition> {
  return { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as unknown as Repository<PlatformHealthTransition>;
}

function makeLeaderLock(acquired: boolean): jest.Mocked<Pick<RedisLeaderLockService, 'acquire' | 'release'>> {
  return {
    acquire: jest.fn().mockResolvedValue(acquired),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

describe('HealthRetentionPruneCron', () => {
  it('deletes transitions older than 48h when leader lock is acquired', async () => {
    const exec = jest.fn().mockResolvedValue({ affected: 7 });
    const lock = makeLeaderLock(true);
    const cron = new HealthRetentionPruneCron(makeRepo(exec), lock as unknown as RedisLeaderLockService);
    await cron.run();
    expect(exec).toHaveBeenCalled();
    // release() must fire so the lock does not outlive this run.
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('skips the delete when another pod holds the leader lock', async () => {
    const exec = jest.fn();
    const lock = makeLeaderLock(false);
    const cron = new HealthRetentionPruneCron(makeRepo(exec), lock as unknown as RedisLeaderLockService);
    await cron.run();
    expect(exec).not.toHaveBeenCalled();
    // release() must NOT be called when we never held the lock.
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('skips the delete when the leader lock rejects (Redis outage)', async () => {
    const exec = jest.fn();
    const lock = {
      acquire: jest.fn().mockRejectedValue(new Error('Redis down')),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const cron = new HealthRetentionPruneCron(makeRepo(exec), lock as unknown as RedisLeaderLockService);
    await expect(cron.run()).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('releases the lock in finally even when the prune throws', async () => {
    const exec = jest.fn().mockRejectedValue(new Error('DB failure'));
    const lock = makeLeaderLock(true);
    const cron = new HealthRetentionPruneCron(makeRepo(exec), lock as unknown as RedisLeaderLockService);
    // The error from the DELETE propagates — but release() still fires.
    await expect(cron.run()).rejects.toThrow('DB failure');
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('prune can run on consecutive days (lock acquirable after release)', async () => {
    // Simulate a real RedisLeaderLockService: acquire() returns true the first
    // time, and after release() is called (simulated by resetting the mock) it
    // returns true again — proving the lock is not still held between daily runs.
    const exec = jest.fn().mockResolvedValue({ affected: 3 });
    let held = false;
    const lock = {
      acquire: jest.fn().mockImplementation(() => {
        if (held) return Promise.resolve(false); // still held → skip
        held = true;
        return Promise.resolve(true);
      }),
      release: jest.fn().mockImplementation(() => {
        held = false; // simulate the key being deleted
        return Promise.resolve();
      }),
    };
    const cron = new HealthRetentionPruneCron(makeRepo(exec), lock as unknown as RedisLeaderLockService);

    // Day 1 run — acquires, prunes, releases.
    await cron.run();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(lock.release).toHaveBeenCalledTimes(1);

    // Day 2 run — lock was released so it can be re-acquired.
    await cron.run();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(lock.release).toHaveBeenCalledTimes(2);
  });
});
