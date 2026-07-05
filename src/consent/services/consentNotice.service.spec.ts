import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import {
  ConsentAckModeENUM,
  ConsentAcknowledgement,
  ConsentFeatureKeyENUM,
  ConsentFrequencyENUM,
  ConsentGateTypeENUM,
  ConsentNotice,
  ConsentNoticeStatusENUM,
  CreateConsentNoticeDTO,
  RoleENUM,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import {
  CONSENT_NOTICE_ARCHIVED,
  CONSENT_NOTICE_CREATED,
  CONSENT_NOTICE_PUBLISHED,
  CONSENT_NOTICE_UPDATED,
  CONSENT_NOTICE_VERSION_BUMPED,
} from '../events/consent.events.js';
import { ConsentNoticeService } from './consentNotice.service.js';

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';
const NOTICE_ID = '00000000-0000-0000-0000-000000000002';

function makeNotice(overrides: Partial<ConsentNotice> = {}): ConsentNotice {
  return {
    noticeId: NOTICE_ID,
    key: 'community-templates-disclaimer',
    title: 'Community Templates Disclaimer',
    body: 'Please read before proceeding.',
    version: 1,
    gateType: ConsentGateTypeENUM.FEATURE,
    featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES,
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

function makeCreateDto(overrides: Partial<CreateConsentNoticeDTO> = {}): CreateConsentNoticeDTO {
  return {
    key: 'community-templates-disclaimer',
    title: 'Community Templates Disclaimer',
    body: 'Please read before proceeding.',
    gateType: ConsentGateTypeENUM.FEATURE,
    featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES,
    ackMode: ConsentAckModeENUM.PER_USER,
    targetRoles: [] as RoleENUM[],
    frequency: ConsentFrequencyENUM.ONCE,
    ...overrides,
  };
}

function makeQueryFailedError(message: string): QueryFailedError {
  const err = new QueryFailedError('INSERT INTO consent_notices', [], new Error(message));
  Object.defineProperty(err, 'message', { value: message });
  return err;
}

// Plain jest.Mock per method so `expect(repo.x)` does not trip unbound-method
// (jest.Mocked<T> carries the class's `this`-typing). Cast at the DI boundary.
type NoticeRepoMock = { create: jest.Mock; save: jest.Mock; findOne: jest.Mock };
type NoticeReadRepoMock = { find: jest.Mock; findOne: jest.Mock };
type AckReadRepoMock = { findAndCount: jest.Mock };
type EventsMock = { sendMessage: jest.Mock };

describe('ConsentNoticeService', () => {
  let service: ConsentNoticeService;
  let repo: NoticeRepoMock;
  let readRepo: NoticeReadRepoMock;
  let ackReadRepo: AckReadRepoMock;
  let events: EventsMock;

  beforeEach(async () => {
    repo = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
    };

    readRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
    };

    ackReadRepo = {
      findAndCount: jest.fn(),
    };

    events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ConsentNoticeService,
        { provide: getRepositoryToken(ConsentNotice), useValue: repo },
        { provide: getRepositoryToken(ConsentNotice, 'read'), useValue: readRepo },
        { provide: getRepositoryToken(ConsentAcknowledgement, 'read'), useValue: ackReadRepo },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();

    service = moduleRef.get(ConsentNoticeService);
  });

  describe('list()', () => {
    it('returns rows newest-first from the read repo', async () => {
      const rows = [makeNotice({ noticeId: 'a' }), makeNotice({ noticeId: 'b' })];
      readRepo.find.mockResolvedValue(rows);

      const result = await service.list();

      expect(readRepo.find).toHaveBeenCalledWith({ order: { createdAt: 'DESC' } });
      expect(result).toEqual(rows);
    });
  });

  describe('findOne()', () => {
    it('returns the row from the read repo when found', async () => {
      const row = makeNotice();
      readRepo.findOne.mockResolvedValue(row);

      const result = await service.findOne(NOTICE_ID);

      expect(readRepo.findOne).toHaveBeenCalledWith({ where: { noticeId: NOTICE_ID } });
      expect(result).toEqual(row);
    });

    it('throws NotFoundException when the row is missing', async () => {
      readRepo.findOne.mockResolvedValue(null);

      await expect(service.findOne(NOTICE_ID)).rejects.toThrow(NotFoundException);
    });
  });

  describe('create()', () => {
    it('saves via write repo as DRAFT version 1, emits consent.notice_created, returns saved row', async () => {
      const dto = makeCreateDto();
      const built = makeNotice();
      const saved = makeNotice();
      repo.create.mockReturnValue(built);
      repo.save.mockResolvedValue(saved);

      const result = await service.create(dto, ACTOR_ID);

      expect(repo.create).toHaveBeenCalledWith({
        ...dto,
        status: ConsentNoticeStatusENUM.DRAFT,
        version: 1,
      });
      expect(repo.save).toHaveBeenCalledWith(built);
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_CREATED, {
        noticeId: saved.noticeId,
        key: saved.key,
        version: saved.version,
        actorUserId: ACTOR_ID,
      });
      expect(result).toEqual(saved);
    });

    it('rejects gateType=FEATURE without featureKey (400)', async () => {
      const dto = makeCreateDto({ featureKey: undefined });
      repo.create.mockReturnValue(makeNotice({ featureKey: null }));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects gateType=APP_WIDE with a featureKey set (400)', async () => {
      const dto = makeCreateDto({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_FORUM });
      repo.create.mockReturnValue(makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_FORUM }));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects frequency=EVERY_TIME + gateType=APP_WIDE (400)', async () => {
      const dto = makeCreateDto({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: undefined, frequency: ConsentFrequencyENUM.EVERY_TIME });
      repo.create.mockReturnValue(
        makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, frequency: ConsentFrequencyENUM.EVERY_TIME }),
      );

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects ackMode=ORG without minAckRole (400)', async () => {
      const dto = makeCreateDto({ ackMode: ConsentAckModeENUM.ORG });
      repo.create.mockReturnValue(makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: null }));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects ackMode=PER_USER with a minAckRole set (400)', async () => {
      const dto = makeCreateDto({ ackMode: ConsentAckModeENUM.PER_USER, minAckRole: RoleENUM.OWNER });
      repo.create.mockReturnValue(makeNotice({ ackMode: ConsentAckModeENUM.PER_USER, minAckRole: RoleENUM.OWNER }));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('throws ConflictException on uq_consent_notices_key violation, emits nothing', async () => {
      const dto = makeCreateDto();
      repo.create.mockReturnValue(makeNotice());
      repo.save.mockRejectedValue(makeQueryFailedError('duplicate key value violates unique constraint "uq_consent_notices_key"'));

      await expect(service.create(dto, ACTOR_ID)).rejects.toThrow(ConflictException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('update()', () => {
    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.update(NOTICE_ID, { title: 'New' }, ACTOR_ID)).rejects.toThrow(NotFoundException);
    });

    it('updates title/body on a DRAFT notice without bumping version, emits consent.notice_updated', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT, version: 1 });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.update(NOTICE_ID, { title: 'Updated title' }, ACTOR_ID);

      expect(repo.findOne).toHaveBeenCalledWith({ where: { noticeId: NOTICE_ID } });
      expect(result.title).toBe('Updated title');
      expect(result.version).toBe(1);
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_UPDATED, {
        noticeId: existing.noticeId,
        key: existing.key,
        version: 1,
        actorUserId: ACTOR_ID,
      });
    });

    it('updates title/body on an ACTIVE notice without bumping version', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE, version: 3 });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.update(NOTICE_ID, { body: 'Updated body' }, ACTOR_ID);

      expect(result.body).toBe('Updated body');
      expect(result.version).toBe(3);
    });

    it('rejects changing frequency on an ACTIVE notice (400)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE });
      repo.findOne.mockResolvedValue(existing);

      await expect(service.update(NOTICE_ID, { frequency: ConsentFrequencyENUM.EVERY_TIME }, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects changing gateType/featureKey/ackMode/minAckRole on an ARCHIVED notice (400)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ARCHIVED });
      repo.findOne.mockResolvedValue(existing);

      await expect(service.update(NOTICE_ID, { gateType: ConsentGateTypeENUM.APP_WIDE }, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('allows a same-value resend of a frozen field on an ACTIVE notice (no 400)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE, gateType: ConsentGateTypeENUM.FEATURE });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      // Re-sending the SAME gateType value alongside a real title change must
      // succeed — the guard rejects a CHANGE, not mere presence in the DTO.
      const result = await service.update(NOTICE_ID, { gateType: ConsentGateTypeENUM.FEATURE, title: 'Refreshed title' }, ACTOR_ID);

      expect(result.title).toBe('Refreshed title');
      expect(repo.save).toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_UPDATED, {
        noticeId: existing.noticeId,
        key: existing.key,
        version: existing.version,
        actorUserId: ACTOR_ID,
      });
    });

    it('allows changing gateType/featureKey/ackMode/frequency/minAckRole while still DRAFT', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.update(NOTICE_ID, { ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.OWNER }, ACTOR_ID);

      expect(result.ackMode).toBe(ConsentAckModeENUM.ORG);
      expect(result.minAckRole).toBe(RoleENUM.OWNER);
    });

    it('re-validates the merged result and rejects an incoherent DRAFT update (400)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT, gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null });
      repo.findOne.mockResolvedValue(existing);

      // Switching to FEATURE without supplying a featureKey must fail the
      // merged-result coherence check, same as create().
      await expect(service.update(NOTICE_ID, { gateType: ConsentGateTypeENUM.FEATURE }, ACTOR_ID)).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('publish()', () => {
    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.publish(NOTICE_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
    });

    it('publishes a DRAFT notice to ACTIVE, emits consent.notice_published', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.publish(NOTICE_ID, ACTOR_ID);

      expect(result.status).toBe(ConsentNoticeStatusENUM.ACTIVE);
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_PUBLISHED, {
        noticeId: existing.noticeId,
        key: existing.key,
        version: existing.version,
        actorUserId: ACTOR_ID,
      });
    });

    it('rejects publishing a non-DRAFT notice (409)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE });
      repo.findOne.mockResolvedValue(existing);

      await expect(service.publish(NOTICE_ID, ACTOR_ID)).rejects.toThrow(ConflictException);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('bumpVersion()', () => {
    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.bumpVersion(NOTICE_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
    });

    it('increments version on an ACTIVE notice, emits consent.notice_version_bumped', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE, version: 2 });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.bumpVersion(NOTICE_ID, ACTOR_ID);

      expect(result.version).toBe(3);
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_VERSION_BUMPED, {
        noticeId: existing.noticeId,
        key: existing.key,
        version: 3,
        actorUserId: ACTOR_ID,
      });
    });

    it('rejects bumping a non-ACTIVE notice (409)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT });
      repo.findOne.mockResolvedValue(existing);

      await expect(service.bumpVersion(NOTICE_ID, ACTOR_ID)).rejects.toThrow(ConflictException);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('archive()', () => {
    it('throws NotFoundException when row not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.archive(NOTICE_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
    });

    it('archives a DRAFT notice, emits consent.notice_archived', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.DRAFT });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.archive(NOTICE_ID, ACTOR_ID);

      expect(result.status).toBe(ConsentNoticeStatusENUM.ARCHIVED);
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_NOTICE_ARCHIVED, {
        noticeId: existing.noticeId,
        key: existing.key,
        version: existing.version,
        actorUserId: ACTOR_ID,
      });
    });

    it('archives an ACTIVE notice', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ACTIVE });
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockImplementation((row: ConsentNotice) => Promise.resolve(row));

      const result = await service.archive(NOTICE_ID, ACTOR_ID);

      expect(result.status).toBe(ConsentNoticeStatusENUM.ARCHIVED);
    });

    it('rejects archiving an already-ARCHIVED notice (409, idempotent)', async () => {
      const existing = makeNotice({ status: ConsentNoticeStatusENUM.ARCHIVED });
      repo.findOne.mockResolvedValue(existing);

      await expect(service.archive(NOTICE_ID, ACTOR_ID)).rejects.toThrow(ConflictException);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('listAcknowledgements()', () => {
    it('reads the ack read replica, ordered createdAt DESC, scoped to noticeId, paginated', async () => {
      ackReadRepo.findAndCount.mockResolvedValue([[], 0]);

      const result = await service.listAcknowledgements(NOTICE_ID, 2, 25);

      expect(ackReadRepo.findAndCount).toHaveBeenCalledWith({
        where: { noticeId: NOTICE_ID },
        order: { createdAt: 'DESC' },
        skip: 25,
        take: 25,
      });
      expect(result).toEqual({ items: [], total: 0 });
    });
  });
});
