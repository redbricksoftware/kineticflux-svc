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
    readerRepo = {
      createQueryBuilder: jest.fn(),
      manager: { find: jest.fn().mockResolvedValue([]) },
    };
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

  describe('listEvents', () => {
    it('orders by occurredAt DESC and respects limit', async () => {
      const rows = [
        { id: 'a', eventName: 'e.1', occurredAt: new Date('2026-05-18T12:00:00Z'), organizationId: null, actorUserId: null, payload: {}, redactionStatus: 'redacted' },
        { id: 'b', eventName: 'e.2', occurredAt: new Date('2026-05-18T11:00:00Z'), organizationId: null, actorUserId: null, payload: {}, redactionStatus: 'redacted' },
      ];
      const qb = {
        where:        jest.fn().mockReturnThis(),
        andWhere:     jest.fn().mockReturnThis(),
        orderBy:      jest.fn().mockReturnThis(),
        addOrderBy:   jest.fn().mockReturnThis(),
        limit:        jest.fn().mockReturnThis(),
        getMany:      jest.fn().mockResolvedValue(rows),
      };
      readerRepo.createQueryBuilder = jest.fn().mockReturnValue(qb);

      const out = await service.listEvents({ limit: 2 }, new Date('2026-05-18T13:00:00Z'));

      expect(out.items).toHaveLength(2);
      expect(qb.orderBy).toHaveBeenCalledWith('pel.occurredAt', 'DESC');
    });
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

  describe('record — impersonation tagging via ALS', () => {
    const { withImpersonationContext } = require('../helpers/impersonationContext.als');

    it('stamps impersonationSessionId when invoked inside an impersonation context', async () => {
      await withImpersonationContext(
        { sessionId: 'sess-1', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' },
        async () => {
          await service.record({
            eventName: 'flow.created',
            organizationId: 'o1',
            actorUserId: 'a1',
            payload: {},
            occurredAt: new Date(),
          });
        },
      );
      const saved = writerRepo.save.mock.calls.pop()[0];
      expect(saved.impersonationSessionId).toBe('sess-1');
    });

    it('leaves impersonationSessionId null when no ALS context', async () => {
      await service.record({
        eventName: 'flow.created',
        organizationId: 'o1',
        actorUserId: 'a1',
        payload: {},
        occurredAt: new Date(),
      });
      const saved = writerRepo.save.mock.calls.pop()[0];
      expect(saved.impersonationSessionId).toBeNull();
    });
  });
});
