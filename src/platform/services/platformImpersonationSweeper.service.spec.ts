import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ImpersonationSession, RoleMembership } from '@kineticflux/shared-dto';
import { PlatformImpersonationSweeperService } from './platformImpersonationSweeper.service.js';
import { PlatformImpersonationService } from './platformImpersonation.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

describe('PlatformImpersonationSweeperService', () => {
  let svc: PlatformImpersonationSweeperService;
  let reader: { find: jest.Mock };
  let membershipsReader: { find: jest.Mock };
  let impSvc: { end: jest.Mock };
  let leaderLock: { acquire: jest.Mock; release: jest.Mock };

  beforeEach(async () => {
    reader = { find: jest.fn().mockResolvedValue([]) };
    // Default: admin has no matching RoleMembership row -> falls back to PLATFORM_ADMIN
    membershipsReader = { find: jest.fn().mockResolvedValue([]) };
    impSvc = { end: jest.fn().mockResolvedValue(undefined) };
    leaderLock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      providers: [
        PlatformImpersonationSweeperService,
        { provide: getRepositoryToken(ImpersonationSession, 'read'), useValue: reader },
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: membershipsReader },
        { provide: PlatformImpersonationService, useValue: impSvc },
        { provide: RedisLeaderLockService, useValue: leaderLock },
      ],
    }).compile();
    svc = mod.get(PlatformImpersonationSweeperService);
  });

  it('ends idle sessions with endReason="idle" and resolves PLATFORM_ADMIN role', async () => {
    reader.find
      .mockResolvedValueOnce([{ id: 's1', adminUserId: 'a1' }]) // idle pass, page 1
      .mockResolvedValueOnce([]) // idle pass, page 2 (drained: page 1 < PAGE_SIZE so no page 2 call — kept for safety)
      .mockResolvedValueOnce([]); // hard-cap pass
    await svc.sweep();
    expect(impSvc.end).toHaveBeenCalledWith({ adminUserId: 'a1', adminRole: 'PLATFORM_ADMIN', endReason: 'idle' });
  });

  it('ends hard-capped sessions with endReason="hard_cap" and resolves PLATFORM_ADMIN role', async () => {
    reader.find.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 's2', adminUserId: 'a2' }]);
    await svc.sweep();
    expect(impSvc.end).toHaveBeenCalledWith({ adminUserId: 'a2', adminRole: 'PLATFORM_ADMIN', endReason: 'hard_cap' });
  });

  it('svc-28-F5: stamps SUPER_ADMIN when the admin has a SUPER_ADMIN platform membership', async () => {
    membershipsReader.find.mockResolvedValue([{ userId: 'super-a', role: { roleENUM: 'SUPER_ADMIN' } }]);
    reader.find.mockResolvedValueOnce([{ id: 's5', adminUserId: 'super-a' }]).mockResolvedValueOnce([]);
    await svc.sweep();
    expect(impSvc.end).toHaveBeenCalledWith({ adminUserId: 'super-a', adminRole: 'SUPER_ADMIN', endReason: 'idle' });
  });

  it('partial failure does not abort remaining sessions', async () => {
    reader.find
      .mockResolvedValueOnce([
        { id: 's3', adminUserId: 'a3' },
        { id: 's4', adminUserId: 'a4' },
      ])
      .mockResolvedValueOnce([]);
    impSvc.end.mockRejectedValueOnce(new Error('boom')); // s3 fails
    await svc.sweep();
    expect(impSvc.end).toHaveBeenCalledTimes(2); // s4 still attempted
  });

  it('resolves admin roles for a page in a single batched query, not one per session', async () => {
    reader.find
      .mockResolvedValueOnce([
        { id: 's6', adminUserId: 'a6' },
        { id: 's7', adminUserId: 'a7' },
      ])
      .mockResolvedValueOnce([]);
    await svc.sweep();
    expect(membershipsReader.find).toHaveBeenCalledTimes(1);
  });

  it('skips the sweep entirely when the leader lock is not acquired', async () => {
    leaderLock.acquire.mockResolvedValue(false);
    await svc.sweep();
    expect(reader.find).not.toHaveBeenCalled();
  });

  it('releases the leader lock even when the sweep throws', async () => {
    reader.find.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.sweep()).rejects.toThrow('db down');
    expect(leaderLock.release).toHaveBeenCalledWith('cron:platform-impersonation-sweeper');
  });
});
