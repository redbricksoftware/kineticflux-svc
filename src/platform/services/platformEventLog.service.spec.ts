import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';
import { PlatformEventLogService } from './platformEventLog.service.js';
import { withImpersonationContext } from '../helpers/impersonationContext.als.js';
import { RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';
import { PLATFORM_EVENT_LOG_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';

interface WriterMock {
  create: jest.Mock<PlatformEventLog, [Partial<PlatformEventLog>]>;
  save: jest.Mock<Promise<PlatformEventLog>, [PlatformEventLog]>;
}
interface ReaderMock {
  createQueryBuilder: jest.Mock;
  manager: { find: jest.Mock };
}
describe('PlatformEventLogService', () => {
  let service: PlatformEventLogService;
  let writerRepo: WriterMock;
  let readerRepo: ReaderMock;
  let hub: FakeFanoutHub;

  beforeEach(async () => {
    writerRepo = {
      create: jest.fn((row: Partial<PlatformEventLog>) => ({ ...row, id: 'gen-id' }) as PlatformEventLog),
      save: jest.fn((row: PlatformEventLog) => Promise.resolve(row)),
    };
    readerRepo = {
      createQueryBuilder: jest.fn(),
      manager: { find: jest.fn().mockResolvedValue([]) },
    };
    hub = new FakeFanoutHub();

    const mod = await Test.createTestingModule({
      providers: [PlatformEventLogService, { provide: getRepositoryToken(PlatformEventLog), useValue: writerRepo }, { provide: getRepositoryToken(PlatformEventLog, 'read'), useValue: readerRepo }, { provide: RedisFanoutBus, useValue: hub.bus() }],
    }).compile();

    service = mod.get<PlatformEventLogService>(PlatformEventLogService);
  });

  describe('listEvents', () => {
    it('orders by occurredAt DESC and respects limit', async () => {
      const rows = [
        { id: 'a', eventName: 'e.1', occurredAt: new Date('2026-05-18T12:00:00Z'), organizationId: null, actorUserId: null, payload: {}, redactionStatus: 'redacted' },
        { id: 'b', eventName: 'e.2', occurredAt: new Date('2026-05-18T11:00:00Z'), organizationId: null, actorUserId: null, payload: {}, redactionStatus: 'redacted' },
      ];
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
      readerRepo.createQueryBuilder = jest.fn().mockReturnValue(qb);

      const out = await service.listEvents({ limit: 2 }, new Date('2026-05-18T13:00:00Z'));

      expect(out.items).toHaveLength(2);
      expect(qb.orderBy).toHaveBeenCalledWith('pel.occurredAt', 'DESC');
    });
  });

  describe('record', () => {
    it('persists the row and fans it out on the platform event-log channel', async () => {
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

      // ADR 2026-08-02 (P5): published cluster-wide, NOT pushed into a
      // process-local stream — a tail on another pod must see this row.
      expect(hub.published).toHaveLength(1);
      expect(hub.published[0].channel).toBe(PLATFORM_EVENT_LOG_FANOUT_CHANNEL);
      expect(hub.published[0].payload).toMatchObject({ eventName: 'flow.created', occurredAt: '2026-05-18T10:00:00.000Z' });
    });

    it('does not fan out a row that failed to persist', async () => {
      writerRepo.save.mockRejectedValueOnce(new Error('boom'));

      await service.record({ eventName: 'flow.created', organizationId: null, actorUserId: null, payload: {}, occurredAt: new Date() });

      expect(hub.published).toHaveLength(0);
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
    it('stamps impersonationSessionId when invoked inside an impersonation context', async () => {
      await withImpersonationContext({ sessionId: 'sess-1', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' }, async () => {
        await service.record({
          eventName: 'flow.created',
          organizationId: 'o1',
          actorUserId: 'a1',
          payload: {},
          occurredAt: new Date(),
        });
      });
      // P4: narrow via typed cast on the captured call args tuple
      const [saved] = writerRepo.save.mock.calls.pop() as [PlatformEventLog];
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
      const [saved] = writerRepo.save.mock.calls.pop() as [PlatformEventLog];
      expect(saved.impersonationSessionId).toBeNull();
    });
  });

  describe('record — explicit impersonationSessionId param (svc-auth-rbac-4)', () => {
    it('uses the explicit param even with NO ALS context (request-object propagation)', async () => {
      await service.record({
        eventName: 'flow.created',
        organizationId: 'o1',
        actorUserId: 'a1',
        payload: {},
        occurredAt: new Date(),
        impersonationSessionId: 'sess-explicit',
      });
      const [saved] = writerRepo.save.mock.calls.pop() as [PlatformEventLog];
      expect(saved.impersonationSessionId).toBe('sess-explicit');
    });

    it('explicit param WINS over a divergent ALS context', async () => {
      await withImpersonationContext({ sessionId: 'sess-als', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' }, async () => {
        await service.record({
          eventName: 'flow.created',
          organizationId: 'o1',
          actorUserId: 'a1',
          payload: {},
          occurredAt: new Date(),
          impersonationSessionId: 'sess-explicit',
        });
      });
      const [saved] = writerRepo.save.mock.calls.pop() as [PlatformEventLog];
      expect(saved.impersonationSessionId).toBe('sess-explicit');
    });

    it('explicit null forces "not impersonated" even inside an ALS context', async () => {
      await withImpersonationContext({ sessionId: 'sess-als', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' }, async () => {
        await service.record({
          eventName: 'flow.created',
          organizationId: 'o1',
          actorUserId: 'a1',
          payload: {},
          occurredAt: new Date(),
          impersonationSessionId: null,
        });
      });
      const [saved] = writerRepo.save.mock.calls.pop() as [PlatformEventLog];
      expect(saved.impersonationSessionId).toBeNull();
    });
  });
});
