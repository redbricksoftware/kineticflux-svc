import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';
import { PlatformEventLogPruneService } from './platformEventLogPrune.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

describe('PlatformEventLogPruneService', () => {
  let svc: PlatformEventLogPruneService;
  let repo: { createQueryBuilder: jest.Mock };
  let mockLeaderLock: jest.Mocked<Pick<RedisLeaderLockService, 'acquire'>>;

  beforeEach(async () => {
    repo = {
      createQueryBuilder: jest.fn(() => ({
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 7 }),
      })),
    };
    mockLeaderLock = {
      acquire: jest.fn().mockResolvedValue(true),
    };
    const mod = await Test.createTestingModule({
      providers: [PlatformEventLogPruneService, { provide: getRepositoryToken(PlatformEventLog), useValue: repo }, { provide: RedisLeaderLockService, useValue: mockLeaderLock }],
    }).compile();
    svc = mod.get(PlatformEventLogPruneService);
  });

  afterEach(() => {
    delete process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'];
  });

  it('deletes rows older than the retention window', async () => {
    process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'] = '30';
    const out = await svc.prune();
    expect(out.deleted).toBe(7);
    expect(repo.createQueryBuilder).toHaveBeenCalled();
  });

  // ── SVC-BUG-013: fail loud on a misconfigured retention env value ─────────

  it('defaults to 30 days when the env var is unset', async () => {
    const out = await svc.prune();
    const expected = new Date(Date.now() - 30 * 86_400_000);
    // within a couple seconds of the computed cutoff
    expect(Math.abs(out.cutoff.getTime() - expected.getTime())).toBeLessThan(5_000);
  });

  it('throws (no Invalid Date cutoff) on a non-numeric retention env value', async () => {
    process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'] = 'thirty';
    await expect(svc.prune()).rejects.toThrow(/must be a positive finite number/);
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('throws on a zero/negative retention env value (would prune everything)', async () => {
    process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'] = '0';
    await expect(svc.prune()).rejects.toThrow(/must be a positive finite number/);
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });

  // ── pruneCron leader-lock guard ────────────────────────────────────────

  it('skips prune when leader lock is not acquired', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    await svc.pruneCron();
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('skips prune (safe) when leader lock acquire rejects (Redis down)', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('connection refused'));
    await svc.pruneCron();
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('runs prune when leader lock is acquired', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(true);
    await svc.pruneCron();
    expect(repo.createQueryBuilder).toHaveBeenCalled();
  });
});
