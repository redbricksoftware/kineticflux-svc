import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';
import { PlatformEventLogPruneService } from './platformEventLogPrune.service.js';

describe('PlatformEventLogPruneService', () => {
  let svc: PlatformEventLogPruneService;
  let repo: { createQueryBuilder: jest.Mock };

  beforeEach(async () => {
    repo = {
      createQueryBuilder: jest.fn(() => ({
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 7 }),
      })),
    };
    const mod = await Test.createTestingModule({
      providers: [PlatformEventLogPruneService, { provide: getRepositoryToken(PlatformEventLog), useValue: repo }],
    }).compile();
    svc = mod.get(PlatformEventLogPruneService);
  });

  it('deletes rows older than the retention window', async () => {
    process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'] = '30';
    const out = await svc.prune();
    expect(out.deleted).toBe(7);
    expect(repo.createQueryBuilder).toHaveBeenCalled();
  });
});
