import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';
import { PlatformEventLogService } from './platformEventLog.service';
import { PlatformEventLogStream } from './platformEventLogStream';

describe('PlatformEventLogService', () => {
  let service: PlatformEventLogService;
  let writerRepo: any;
  let readerRepo: any;
  let stream: any;

  beforeEach(async () => {
    writerRepo = {
      create: jest.fn().mockImplementation((row) => ({ ...row, id: 'gen-id' })),
      save: jest.fn().mockImplementation(async (row) => row),
    };
    readerRepo = { createQueryBuilder: jest.fn() };
    stream = { push: jest.fn() };

    const mod = await Test.createTestingModule({
      providers: [
        PlatformEventLogService,
        { provide: getRepositoryToken(PlatformEventLog),          useValue: writerRepo },
        { provide: getRepositoryToken(PlatformEventLog, 'read'),  useValue: readerRepo },
        { provide: PlatformEventLogStream,                        useValue: stream },
      ],
    }).compile();

    service = mod.get(PlatformEventLogService);
  });

  describe('record', () => {
    it('persists the row and pushes to the stream', async () => {
      await service.record({
        eventName: 'flow.created',
        organizationId: '00000000-0000-0000-0000-000000000001',
        actorUserId: '00000000-0000-0000-0000-000000000002',
        payload: { name: 'My Flow' },
        occurredAt: new Date('2026-05-18T10:00:00Z'),
      });

      expect(writerRepo.save).toHaveBeenCalled();
      const saved = writerRepo.save.mock.calls[0][0];
      expect(saved.eventName).toBe('flow.created');
      expect(saved.redactionStatus).toBe('redacted');
      expect(stream.push).toHaveBeenCalled();
    });

    it('swallows persistence errors (must not throw)', async () => {
      writerRepo.save.mockRejectedValueOnce(new Error('boom'));
      await expect(
        service.record({
          eventName: 'flow.created',
          organizationId: null,
          actorUserId: null,
          payload: {},
          occurredAt: new Date(),
        }),
      ).resolves.toBeUndefined();
    });
  });
});
