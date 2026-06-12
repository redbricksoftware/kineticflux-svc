import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ImpersonationSession, RoleMembership } from '@kineticflux/shared-dto';
import { PlatformImpersonationSweeperService } from './platformImpersonationSweeper.service.js';
import { PlatformImpersonationService } from './platformImpersonation.service.js';

describe('PlatformImpersonationSweeperService', () => {
  let svc: PlatformImpersonationSweeperService;
  let reader: { find: jest.Mock };
  let membershipsReader: { findOne: jest.Mock };
  let impSvc: { end: jest.Mock };

  beforeEach(async () => {
    reader = { find: jest.fn().mockResolvedValue([]) };
    // Default: admin has PLATFORM_ADMIN role (no membership returns null)
    membershipsReader = { findOne: jest.fn().mockResolvedValue(null) };
    impSvc = { end: jest.fn().mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      providers: [
        PlatformImpersonationSweeperService,
        { provide: getRepositoryToken(ImpersonationSession, 'read'), useValue: reader },
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: membershipsReader },
        { provide: PlatformImpersonationService, useValue: impSvc },
      ],
    }).compile();
    svc = mod.get(PlatformImpersonationSweeperService);
  });

  it('ends idle sessions with endReason="idle" and resolves PLATFORM_ADMIN role', async () => {
    reader.find
      .mockResolvedValueOnce([{ id: 's1', adminUserId: 'a1' }]) // idle pass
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
    membershipsReader.findOne.mockResolvedValue({ role: { roleENUM: 'SUPER_ADMIN' } });
    reader.find
      .mockResolvedValueOnce([{ id: 's5', adminUserId: 'super-a' }])
      .mockResolvedValueOnce([]);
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
});
