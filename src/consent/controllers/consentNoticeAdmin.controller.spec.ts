import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConsentAckModeENUM, ConsentFrequencyENUM, ConsentGateTypeENUM, ConsentNotice, ConsentNoticeStatusENUM, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { ConsentNoticeService } from '../services/consentNotice.service.js';
import { ConsentNoticeAdminController } from './consentNoticeAdmin.controller.js';

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const NOTICE_ID = '00000000-0000-0000-0000-000000000002';
const ORG_ID = '00000000-0000-0000-0000-000000000003';
const USER_A = '00000000-0000-0000-0000-000000000004';
const USER_B = '00000000-0000-0000-0000-000000000005';

function makeUser(userId = ACTOR_ID): RequestUser {
  return { sub: userId, username: 'admin', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
}

function makeNotice(overrides: Partial<ConsentNotice> = {}): ConsentNotice {
  return {
    noticeId: NOTICE_ID,
    key: 'community-templates-disclaimer',
    title: 'Community Templates',
    body: 'Using community templates means...',
    version: 1,
    gateType: ConsentGateTypeENUM.FEATURE,
    featureKey: null,
    ackMode: ConsentAckModeENUM.PER_USER,
    minAckRole: null,
    targetRoles: [],
    frequency: ConsentFrequencyENUM.ONCE,
    everyTimeTtlHours: 24,
    status: ConsentNoticeStatusENUM.DRAFT,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

interface ConsentNoticeServiceMock {
  list: jest.Mock;
  findOne: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  publish: jest.Mock;
  bumpVersion: jest.Mock;
  archive: jest.Mock;
  listAcknowledgements: jest.Mock;
}

describe('ConsentNoticeAdminController', () => {
  let controller: ConsentNoticeAdminController;
  let service: ConsentNoticeServiceMock;
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      publish: jest.fn(),
      bumpVersion: jest.fn(),
      archive: jest.fn(),
      listAcknowledgements: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ConsentNoticeAdminController],
      providers: [{ provide: ConsentNoticeService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(ConsentNoticeAdminController);
    reflector = module.get(Reflector);
  });

  describe('permissions metadata', () => {
    // Class-level @RequirePermissions — every route on this controller
    // requires CONSENT_NOTICE_MANAGE, so the decorator sits on the class
    // rather than repeated on each handler (mirrors the brief's example).
    it('requires CONSENT_NOTICE_MANAGE on the whole controller', () => {
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, ConsentNoticeAdminController);
      expect(perms).toContain(PermissionENUM.CONSENT_NOTICE_MANAGE);
    });
  });

  describe('create()', () => {
    it('delegates to service.create with body and actorUserId from @CurrentUser()', async () => {
      const dto = {
        key: 'community-templates-disclaimer',
        title: 'Community Templates',
        body: 'Body',
        gateType: ConsentGateTypeENUM.FEATURE,
        ackMode: ConsentAckModeENUM.PER_USER,
        targetRoles: [],
        frequency: ConsentFrequencyENUM.ONCE,
      };
      const saved = makeNotice();
      service.create.mockResolvedValue(saved);

      const result = await controller.create(dto, makeUser());

      expect(service.create).toHaveBeenCalledWith(dto, ACTOR_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from service', async () => {
      service.create.mockRejectedValue(new ConflictException('A consent notice with that key already exists'));

      await expect(controller.create({ key: 'x', title: 'x', body: 'x', gateType: ConsentGateTypeENUM.APP_WIDE, ackMode: ConsentAckModeENUM.PER_USER, targetRoles: [], frequency: ConsentFrequencyENUM.ONCE }, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('list()', () => {
    it('delegates to service.list', async () => {
      const rows = [makeNotice()];
      service.list.mockResolvedValue(rows);

      const result = await controller.list();

      expect(service.list).toHaveBeenCalled();
      expect(result).toEqual(rows);
    });
  });

  describe('findOne()', () => {
    it('delegates to service.findOne with noticeId', async () => {
      const row = makeNotice();
      service.findOne.mockResolvedValue(row);

      const result = await controller.findOne(NOTICE_ID);

      expect(service.findOne).toHaveBeenCalledWith(NOTICE_ID);
      expect(result).toEqual(row);
    });

    it('propagates NotFoundException from service', async () => {
      service.findOne.mockRejectedValue(new NotFoundException());

      await expect(controller.findOne(NOTICE_ID)).rejects.toThrow(NotFoundException);
    });
  });

  describe('update()', () => {
    it('delegates to service.update with noticeId, body, and actorUserId', async () => {
      const saved = makeNotice({ title: 'New Title' });
      service.update.mockResolvedValue(saved);

      const result = await controller.update(NOTICE_ID, { title: 'New Title' }, makeUser());

      expect(service.update).toHaveBeenCalledWith(NOTICE_ID, { title: 'New Title' }, ACTOR_ID);
      expect(result).toEqual(saved);
    });
  });

  describe('publish()', () => {
    it('delegates to service.publish with noticeId and actorUserId', async () => {
      const saved = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE });
      service.publish.mockResolvedValue(saved);

      const result = await controller.publish(NOTICE_ID, makeUser());

      expect(service.publish).toHaveBeenCalledWith(NOTICE_ID, ACTOR_ID);
      expect(result).toEqual(saved);
    });

    it('propagates ConflictException from service', async () => {
      service.publish.mockRejectedValue(new ConflictException());

      await expect(controller.publish(NOTICE_ID, makeUser())).rejects.toThrow(ConflictException);
    });
  });

  describe('bumpVersion()', () => {
    it('delegates to service.bumpVersion with noticeId and actorUserId', async () => {
      const saved = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE, version: 2 });
      service.bumpVersion.mockResolvedValue(saved);

      const result = await controller.bumpVersion(NOTICE_ID, makeUser());

      expect(service.bumpVersion).toHaveBeenCalledWith(NOTICE_ID, ACTOR_ID);
      expect(result).toEqual(saved);
    });
  });

  describe('archive()', () => {
    it('delegates to service.archive with noticeId and actorUserId', async () => {
      const saved = makeNotice({ status: ConsentNoticeStatusENUM.ARCHIVED });
      service.archive.mockResolvedValue(saved);

      const result = await controller.archive(NOTICE_ID, makeUser());

      expect(service.archive).toHaveBeenCalledWith(NOTICE_ID, ACTOR_ID);
      expect(result).toEqual(saved);
    });
  });

  describe('listAcknowledgements()', () => {
    const ackRows = [
      {
        ackId: '00000000-0000-0000-0000-0000000000a1',
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: USER_A,
        ackedByUserId: USER_A,
        ackedByRole: RoleENUM.MEMBER,
        frequency: ConsentFrequencyENUM.ONCE,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        ackId: '00000000-0000-0000-0000-0000000000a2',
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: null,
        ackedByUserId: USER_B,
        ackedByRole: RoleENUM.ADMIN,
        frequency: ConsentFrequencyENUM.ONCE,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    ];

    it('delegates to service.listAcknowledgements with page/pageSize and returns JSON by default', async () => {
      service.listAcknowledgements.mockResolvedValue({ items: ackRows, total: 2 });
      const res = { type: jest.fn() };

      const result = await controller.listAcknowledgements(NOTICE_ID, 1, 50, undefined, res as never);

      expect(service.listAcknowledgements).toHaveBeenCalledWith(NOTICE_ID, 1, 50);
      expect(res.type).not.toHaveBeenCalled();
      expect(result).toEqual({ items: ackRows, total: 2 });
    });

    it('returns a text/csv body with header + one row per ack when format=csv', async () => {
      service.listAcknowledgements.mockResolvedValue({ items: ackRows, total: 2 });
      const res = { type: jest.fn() };

      const result = await controller.listAcknowledgements(NOTICE_ID, 1, 50, 'csv', res as never);

      expect(res.type).toHaveBeenCalledWith('text/csv');
      expect(result).toBe(
        [
          'ackId,noticeId,noticeVersion,organizationId,userId,ackedByUserId,ackedByRole,frequency,createdAt',
          `${ackRows[0].ackId},${NOTICE_ID},1,${ORG_ID},${USER_A},${USER_A},MEMBER,ONCE,2026-01-02T00:00:00.000Z`,
          `${ackRows[1].ackId},${NOTICE_ID},1,${ORG_ID},,${USER_B},ADMIN,ONCE,2026-01-03T00:00:00.000Z`,
        ].join('\n'),
      );
    });
  });
});
