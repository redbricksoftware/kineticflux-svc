import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull, MoreThan, QueryFailedError } from 'typeorm';
import { AcknowledgeConsentDTO, ConsentAckModeENUM, ConsentAcknowledgement, ConsentFeatureKeyENUM, ConsentFrequencyENUM, ConsentGateTypeENUM, ConsentNotice, ConsentNoticeStatusENUM, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CONSENT_ACKNOWLEDGED } from '../events/consent.events.js';
import { ConsentRequiredException } from '../exceptions/consentRequired.exception.js';
import { ConsentEvaluationService } from './consentEvaluation.service.js';

const ORG_ID = '00000000-0000-0000-0000-000000000010';
const USER_ID = '00000000-0000-0000-0000-000000000011';
const NOTICE_ID = '00000000-0000-0000-0000-000000000012';
const OTHER_USER_ID = '00000000-0000-0000-0000-000000000013';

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
    status: ConsentNoticeStatusENUM.ACTIVE,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

function makeMembership(roleENUM: RoleENUM | null): { role: { roleENUM: RoleENUM | null } } {
  return { role: { roleENUM } };
}

function makeQueryFailedError(code: string): QueryFailedError {
  // QueryFailedError copies the driver error's own properties (code included)
  // onto itself, mirroring how `pg` actually reports a SQLSTATE.
  const driverError = Object.assign(new Error('duplicate key value violates unique constraint'), { code });
  return new QueryFailedError('INSERT INTO consent_acknowledgements', [], driverError);
}

// Plain jest.Mock per method so `expect(repo.x)` does not trip unbound-method
// (jest.Mocked<T> carries the class's `this`-typing). Cast at the DI boundary.
type NoticeRepoMock = { findOne: jest.Mock };
type NoticeReadRepoMock = { find: jest.Mock };
type AckRepoMock = { insert: jest.Mock; findOne: jest.Mock };
type AckReadRepoMock = { findOne: jest.Mock; find: jest.Mock };
type MembershipReadRepoMock = { findOne: jest.Mock };
type EventsMock = { sendMessage: jest.Mock };

describe('ConsentEvaluationService', () => {
  let service: ConsentEvaluationService;
  let noticeRepo: NoticeRepoMock;
  let noticeReadRepo: NoticeReadRepoMock;
  let ackRepo: AckRepoMock;
  let ackReadRepo: AckReadRepoMock;
  let membershipReadRepo: MembershipReadRepoMock;
  let events: EventsMock;

  beforeEach(async () => {
    noticeRepo = { findOne: jest.fn() };
    noticeReadRepo = { find: jest.fn() };
    ackRepo = { insert: jest.fn(), findOne: jest.fn() };
    ackReadRepo = { findOne: jest.fn(), find: jest.fn().mockResolvedValue([]) };
    membershipReadRepo = { findOne: jest.fn() };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ConsentEvaluationService,
        { provide: getRepositoryToken(ConsentNotice), useValue: noticeRepo },
        { provide: getRepositoryToken(ConsentNotice, 'read'), useValue: noticeReadRepo },
        { provide: getRepositoryToken(ConsentAcknowledgement), useValue: ackRepo },
        { provide: getRepositoryToken(ConsentAcknowledgement, 'read'), useValue: ackReadRepo },
        { provide: getRepositoryToken(RoleMembership, 'read'), useValue: membershipReadRepo },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();

    service = moduleRef.get(ConsentEvaluationService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getCallerOrgRole()', () => {
    it('returns the roleENUM of the active membership', async () => {
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      const result = await service.getCallerOrgRole(USER_ID, ORG_ID);

      expect(membershipReadRepo.findOne).toHaveBeenCalledWith({
        where: { userId: USER_ID, organizationId: ORG_ID, isActive: true },
        relations: { role: true },
      });
      expect(result).toBe(RoleENUM.MEMBER);
    });

    it('returns null when there is no active membership (e.g. a platform admin browsing)', async () => {
      membershipReadRepo.findOne.mockResolvedValue(null);

      const result = await service.getCallerOrgRole(USER_ID, ORG_ID);

      expect(result).toBeNull();
    });
  });

  describe('isSatisfied() — satisfaction semantics', () => {
    it('PER_USER: true when a matching ack row exists at the current version', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.PER_USER, version: 1 });
      ackReadRepo.findOne.mockResolvedValue({ ackId: 'a1' });

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(ackReadRepo.findOne).toHaveBeenCalledWith({
        where: { noticeId: NOTICE_ID, noticeVersion: 1, organizationId: ORG_ID, userId: USER_ID },
      });
      expect(result).toBe(true);
    });

    it('PER_USER: false when no matching ack row exists', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.PER_USER });
      ackReadRepo.findOne.mockResolvedValue(null);

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(result).toBe(false);
    });

    it('version-bump invalidation: queries by the CURRENT (bumped) notice version, so a stale ack never satisfies', async () => {
      // The notice was bumped from v1 to v2. A real DB, queried with
      // noticeVersion: 2, would not match the old v1 ack row, so the repo
      // mock returns null — but the important assertion is that the query
      // embeds the *current* version, not the version the ack was signed at.
      const notice = makeNotice({ version: 2 });
      ackReadRepo.findOne.mockResolvedValue(null);

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(ackReadRepo.findOne).toHaveBeenCalledWith({
        where: { noticeId: NOTICE_ID, noticeVersion: 2, organizationId: ORG_ID, userId: USER_ID },
      });
      expect(result).toBe(false);
    });

    it('ORG: queries userId: IsNull() regardless of the caller, so an org-wide ack clears the gate for a MEMBER', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.ADMIN });
      ackReadRepo.findOne.mockResolvedValue({ ackId: 'org-ack', userId: null });

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(ackReadRepo.findOne).toHaveBeenCalledWith({
        where: { noticeId: NOTICE_ID, noticeVersion: 1, organizationId: ORG_ID, userId: IsNull() },
      });
      expect(result).toBe(true);
    });

    it('ONCE: does not add a createdAt filter to the where clause', async () => {
      const notice = makeNotice({ frequency: ConsentFrequencyENUM.ONCE });
      ackReadRepo.findOne.mockResolvedValue(null);

      await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      const where = ((ackReadRepo.findOne.mock.calls[0] as unknown[])[0] as { where: Record<string, unknown> }).where;
      expect(where.createdAt).toBeUndefined();
    });

    it('EVERY_TIME: adds a createdAt MoreThan(now - ttlHours) filter and is satisfied when a recent ack exists', async () => {
      const fixedNow = new Date('2026-07-05T12:00:00.000Z');
      jest.useFakeTimers().setSystemTime(fixedNow);
      const notice = makeNotice({ frequency: ConsentFrequencyENUM.EVERY_TIME, everyTimeTtlHours: 6 });
      ackReadRepo.findOne.mockResolvedValue({ ackId: 'recent' });

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(ackReadRepo.findOne).toHaveBeenCalledWith({
        where: {
          noticeId: NOTICE_ID,
          noticeVersion: 1,
          organizationId: ORG_ID,
          userId: USER_ID,
          createdAt: MoreThan(new Date(fixedNow.getTime() - 6 * 3600_000)),
        },
      });
      expect(result).toBe(true);
    });

    it('EVERY_TIME TTL-expired: the last ack falls outside the TTL window, so satisfied is false', async () => {
      const fixedNow = new Date('2026-07-05T12:00:00.000Z');
      jest.useFakeTimers().setSystemTime(fixedNow);
      const notice = makeNotice({ frequency: ConsentFrequencyENUM.EVERY_TIME, everyTimeTtlHours: 6 });
      // A real query with createdAt: MoreThan(now - 6h) would exclude an ack
      // older than the TTL window, so the repo returns null.
      ackReadRepo.findOne.mockResolvedValue(null);

      const result = await service.isSatisfied(notice, ORG_ID, USER_ID, RoleENUM.MEMBER);

      expect(ackReadRepo.findOne).toHaveBeenCalledWith({
        where: {
          noticeId: NOTICE_ID,
          noticeVersion: 1,
          organizationId: ORG_ID,
          userId: USER_ID,
          createdAt: MoreThan(new Date(fixedNow.getTime() - 6 * 3600_000)),
        },
      });
      expect(result).toBe(false);
    });
  });

  describe('getActiveNotices() / invalidateNoticeCache() — notice cache', () => {
    it('hits the read repo only once per 10s window', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-05T12:00:00.000Z'));
      noticeReadRepo.find.mockResolvedValue([makeNotice()]);

      await service.getActiveNotices();
      await service.getActiveNotices();
      jest.advanceTimersByTime(9_999);
      await service.getActiveNotices();

      expect(noticeReadRepo.find).toHaveBeenCalledTimes(1);
    });

    it('refetches once the 10s window elapses', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-05T12:00:00.000Z'));
      noticeReadRepo.find.mockResolvedValue([makeNotice()]);

      await service.getActiveNotices();
      jest.advanceTimersByTime(10_000);
      await service.getActiveNotices();

      expect(noticeReadRepo.find).toHaveBeenCalledTimes(2);
    });

    it('invalidateNoticeCache() forces a refetch even inside the window', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-05T12:00:00.000Z'));
      noticeReadRepo.find.mockResolvedValue([makeNotice()]);

      await service.getActiveNotices();
      service.invalidateNoticeCache();
      await service.getActiveNotices();

      expect(noticeReadRepo.find).toHaveBeenCalledTimes(2);
    });

    it('queries only ACTIVE notices', async () => {
      noticeReadRepo.find.mockResolvedValue([]);

      await service.getActiveNotices();

      expect(noticeReadRepo.find).toHaveBeenCalledWith({ where: { status: ConsentNoticeStatusENUM.ACTIVE } });
    });
  });

  describe('computePending() — targeting, cache reuse, canSign, EVERY_TIME always-include', () => {
    // Staff cannot sign for the organization, so a notice for "everybody" locked them out of its support routes.
    it('asks nobody who has no role in the organization (svc-045-01)', async () => {
      const notice = makeNotice({ targetRoles: [] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(null);
      ackReadRepo.findOne.mockResolvedValue(null);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result).toEqual([]);
      noticeReadRepo.find.mockResolvedValue([makeNotice({ targetRoles: [], gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null })]);
      service.invalidateNoticeCache();
      await expect(service.assertAppWideConsent(ORG_ID, USER_ID)).resolves.toBeUndefined();
    });

    it.each([ConsentAckModeENUM.PER_USER, ConsentAckModeENUM.ORG])('keeps a feature closed to whoever has no role until its terms are accepted (%s, D89)', async (ackMode) => {
      noticeReadRepo.find.mockResolvedValue([makeNotice({ ackMode, minAckRole: RoleENUM.ADMIN, targetRoles: [RoleENUM.ADMIN] })]);
      membershipReadRepo.findOne.mockResolvedValue(null);
      ackReadRepo.find.mockResolvedValue([]);
      const enter = (): Promise<void> => service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID);
      await expect(enter()).rejects.toMatchObject({ response: { code: 'CONSENT_REQUIRED', notices: [{ canSign: false }] } });
      ackReadRepo.find.mockResolvedValue([{ noticeId: NOTICE_ID, noticeVersion: 1, userId: ackMode === ConsentAckModeENUM.ORG ? null : USER_ID, createdAt: new Date() }]);
      await expect(enter()).resolves.toBeUndefined();
    });

    it('excludes a notice whose targetRoles does not include the caller role', async () => {
      const notice = makeNotice({ targetRoles: [RoleENUM.OWNER] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.findOne.mockResolvedValue(null);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result).toHaveLength(0);
    });

    it('excludes a targetRoles-scoped notice for a caller with no org role', async () => {
      const notice = makeNotice({ targetRoles: [RoleENUM.MEMBER] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(null);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result).toHaveLength(0);
    });

    it('excludes a satisfied ONCE notice', async () => {
      const notice = makeNotice({ frequency: ConsentFrequencyENUM.ONCE });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([{ ackId: 'a1', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result).toHaveLength(0);
    });

    it('always includes an EVERY_TIME notice, with satisfied reflecting the current ack state', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, frequency: ConsentFrequencyENUM.EVERY_TIME });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([{ ackId: 'recent', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ noticeId: NOTICE_ID, satisfied: true });
    });

    it('PER_USER mode: a member can sign', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.PER_USER, targetRoles: [] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      ackReadRepo.find.mockResolvedValue([]);

      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      const withRole = await service.computePending(ORG_ID, USER_ID);
      expect(withRole[0]).toMatchObject({ canSign: true });
    });

    it('ORG mode: canSign is true only when the caller role meets minAckRole', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.ADMIN });
      noticeReadRepo.find.mockResolvedValue([notice]);
      ackReadRepo.find.mockResolvedValue([]);

      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      const belowThreshold = await service.computePending(ORG_ID, USER_ID);
      expect(belowThreshold[0]).toMatchObject({ canSign: false });

      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.ADMIN));
      const atThreshold = await service.computePending(ORG_ID, USER_ID);
      expect(atThreshold[0]).toMatchObject({ canSign: true });
    });

    // A notice for members that an admin has to sign blocked all members for good: no admin saw it or could sign it.
    it('ORG mode: whoever may sign sees the notice and signs it, though it is not aimed at them and does not block them (svc-045-02)', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.ADMIN, targetRoles: [RoleENUM.MEMBER] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      noticeRepo.findOne.mockResolvedValue(notice);
      ackReadRepo.find.mockResolvedValue([]);

      for (const role of [RoleENUM.ADMIN, RoleENUM.OWNER]) {
        membershipReadRepo.findOne.mockResolvedValue(makeMembership(role));
        await expect(service.computePending(ORG_ID, USER_ID)).resolves.toMatchObject([{ noticeId: NOTICE_ID, canSign: true, satisfied: false }]);
        await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).resolves.toBeUndefined();
        await service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, { noticeVersion: 1 });
      }
      expect(ackRepo.insert).toHaveBeenCalledTimes(2);

      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.VIEWER));
      await expect(service.computePending(ORG_ID, USER_ID)).resolves.toEqual([]);
      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, { noticeVersion: 1 })).rejects.toThrow(ForbiddenException);
    });

    it('maps minAckRole and the full DTO field set', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.OWNER, gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.OWNER));
      ackReadRepo.find.mockResolvedValue([]);

      const result = await service.computePending(ORG_ID, USER_ID);

      expect(result[0]).toEqual({
        noticeId: notice.noticeId,
        key: notice.key,
        title: notice.title,
        body: notice.body,
        version: notice.version,
        gateType: ConsentGateTypeENUM.APP_WIDE,
        featureKey: null,
        minAckRole: RoleENUM.OWNER,
        ackMode: ConsentAckModeENUM.ORG,
        frequency: notice.frequency,
        canSign: true,
        satisfied: false,
      });
    });

    it('reuses the cached notice list but always re-queries ack state', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-05T12:00:00.000Z'));
      const notice = makeNotice();
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      ackReadRepo.find.mockResolvedValueOnce([]);
      const first = await service.computePending(ORG_ID, USER_ID);
      expect(first).toHaveLength(1);

      ackReadRepo.find.mockResolvedValueOnce([{ ackId: 'now-acked', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);
      const second = await service.computePending(ORG_ID, USER_ID);
      expect(second).toHaveLength(0);

      expect(noticeReadRepo.find).toHaveBeenCalledTimes(1);
      expect(ackReadRepo.find).toHaveBeenCalledTimes(2);
    });
  });

  describe('assertFeatureConsent()', () => {
    it('no-ops when the caller is not targeted by any blocking FEATURE notice', async () => {
      noticeReadRepo.find.mockResolvedValue([]);

      await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).resolves.toBeUndefined();
    });

    it('throws ConsentRequiredException carrying the blocking notice when unsatisfied', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([]);

      await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).rejects.toThrow(ConsentRequiredException);
      try {
        await service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID);
        fail('expected ConsentRequiredException');
      } catch (err) {
        expect(err).toBeInstanceOf(ConsentRequiredException);
        const response = (err as ConsentRequiredException).getResponse() as { notices: Array<{ noticeId: string }> };
        expect(response.notices).toHaveLength(1);
        expect(response.notices[0].noticeId).toBe(NOTICE_ID);
      }
    });

    it('ignores notices for a different featureKey', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_FORUM });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).resolves.toBeUndefined();
    });

    it('ignores APP_WIDE notices', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, frequency: ConsentFrequencyENUM.ONCE });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).resolves.toBeUndefined();
    });

    it('does not throw for a satisfied EVERY_TIME feature notice (TTL semantics, not a one-time gate)', async () => {
      const notice = makeNotice({
        gateType: ConsentGateTypeENUM.FEATURE,
        featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES,
        frequency: ConsentFrequencyENUM.EVERY_TIME,
      });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([{ ackId: 'recent', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);

      await expect(service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID)).resolves.toBeUndefined();
    });
  });

  describe('assertAppWideConsent()', () => {
    it('no-ops when there are no blocking APP_WIDE notices', async () => {
      noticeReadRepo.find.mockResolvedValue([]);

      await expect(service.assertAppWideConsent(ORG_ID, USER_ID)).resolves.toBeUndefined();
    });

    it('throws ConsentRequiredException for an unsatisfied APP_WIDE notice', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, frequency: ConsentFrequencyENUM.ONCE });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([]);

      await expect(service.assertAppWideConsent(ORG_ID, USER_ID)).rejects.toThrow(ConsentRequiredException);
    });

    it('ignores FEATURE notices', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      await expect(service.assertAppWideConsent(ORG_ID, USER_ID)).resolves.toBeUndefined();
    });
  });

  describe('SVC-PERF-003: zero-query fast path + request-scoped caller-role cache', () => {
    it('never calls getCallerOrgRole (membershipReadRepo.findOne) when no active notice survives the predicate', async () => {
      noticeReadRepo.find.mockResolvedValue([]);

      await service.assertAppWideConsent(ORG_ID, USER_ID);

      expect(membershipReadRepo.findOne).not.toHaveBeenCalled();
    });

    it('never calls getCallerOrgRole when the only active notices fail the predicate (e.g. all FEATURE, asserting APP_WIDE)', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES });
      noticeReadRepo.find.mockResolvedValue([notice]);

      await service.assertAppWideConsent(ORG_ID, USER_ID);

      expect(membershipReadRepo.findOne).not.toHaveBeenCalled();
    });

    it('reuses one getCallerOrgRole lookup across assertAppWideConsent + assertFeatureConsent when they share a requestScope object', async () => {
      const appWideNotice = makeNotice({ noticeId: 'app-wide-notice-id', gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, targetRoles: [] });
      const featureNotice = makeNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, targetRoles: [] });
      noticeReadRepo.find.mockResolvedValue([appWideNotice, featureNotice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([
        { ackId: 'a1', noticeId: 'app-wide-notice-id', noticeVersion: 1, userId: USER_ID, createdAt: new Date() },
        { ackId: 'a2', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() },
      ]); // satisfied — no throw

      const requestScope = {};
      await service.assertAppWideConsent(ORG_ID, USER_ID, requestScope);
      await service.assertFeatureConsent(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, ORG_ID, USER_ID, requestScope);

      expect(membershipReadRepo.findOne).toHaveBeenCalledTimes(1);
    });

    it('does NOT share the caller-role cache across two different requestScope objects (no cross-request leakage)', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, targetRoles: [] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([{ ackId: 'a1', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);

      // Two distinct "requests" — each gets its own opaque scope object, the
      // same way ConsentGuard passes a fresh HTTP request object per call.
      await service.assertAppWideConsent(ORG_ID, USER_ID, {});
      await service.assertAppWideConsent(ORG_ID, USER_ID, {});

      expect(membershipReadRepo.findOne).toHaveBeenCalledTimes(2);
    });

    it('falls back to an uncached lookup on every call when no requestScope is passed (e.g. computePending)', async () => {
      const notice = makeNotice({ gateType: ConsentGateTypeENUM.APP_WIDE, featureKey: null, targetRoles: [] });
      noticeReadRepo.find.mockResolvedValue([notice]);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackReadRepo.find.mockResolvedValue([{ ackId: 'a1', noticeId: NOTICE_ID, noticeVersion: 1, userId: USER_ID, createdAt: new Date() }]);

      await service.assertAppWideConsent(ORG_ID, USER_ID);
      await service.assertAppWideConsent(ORG_ID, USER_ID);

      expect(membershipReadRepo.findOne).toHaveBeenCalledTimes(2);
    });
  });

  describe('acknowledge()', () => {
    function makeDto(overrides: Partial<AcknowledgeConsentDTO> = {}): AcknowledgeConsentDTO {
      return { noticeVersion: 1, ...overrides };
    }

    it('throws NotFoundException when the notice does not exist', async () => {
      noticeRepo.findOne.mockResolvedValue(null);

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the notice is not ACTIVE', async () => {
      noticeRepo.findOne.mockResolvedValue(makeNotice({ status: ConsentNoticeStatusENUM.DRAFT }));

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException on a version mismatch', async () => {
      noticeRepo.findOne.mockResolvedValue(makeNotice({ version: 2 }));

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto({ noticeVersion: 1 }))).rejects.toThrow(ConflictException);
    });

    it('throws ForbiddenException when the caller is not targeted', async () => {
      noticeRepo.findOne.mockResolvedValue(makeNotice({ targetRoles: [RoleENUM.OWNER] }));
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(ForbiddenException);
      expect(ackRepo.insert).not.toHaveBeenCalled();
    });

    it('throws ForbiddenException when the caller has no org role (PER_USER mode still requires membership)', async () => {
      noticeRepo.findOne.mockResolvedValue(makeNotice({ ackMode: ConsentAckModeENUM.PER_USER, targetRoles: [] }));
      membershipReadRepo.findOne.mockResolvedValue(null);

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(ForbiddenException);
      expect(ackRepo.insert).not.toHaveBeenCalled();
    });

    it('throws ForbiddenException when ORG mode and the caller role is below minAckRole (sub-minAckRole 403)', async () => {
      noticeRepo.findOne.mockResolvedValue(makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.ADMIN, targetRoles: [] }));
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(ForbiddenException);
      expect(ackRepo.insert).not.toHaveBeenCalled();
    });

    it('inserts a PER_USER ack row scoped to the caller and emits CONSENT_ACKNOWLEDGED', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.PER_USER, targetRoles: [], frequency: ConsentFrequencyENUM.ONCE });
      noticeRepo.findOne.mockResolvedValue(notice);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackRepo.insert.mockResolvedValue(undefined);

      await service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto({ noticeVersion: 1 }));

      expect(ackRepo.insert).toHaveBeenCalledWith({
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        ackedByUserId: USER_ID,
        ackedByRole: RoleENUM.MEMBER,
        frequency: ConsentFrequencyENUM.ONCE,
      });
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_ACKNOWLEDGED, {
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        ackedByUserId: USER_ID,
      });
    });

    it('inserts an ORG ack row with userId: null when the caller meets minAckRole, and emits userId: null', async () => {
      const notice = makeNotice({ ackMode: ConsentAckModeENUM.ORG, minAckRole: RoleENUM.ADMIN, targetRoles: [], frequency: ConsentFrequencyENUM.ONCE });
      noticeRepo.findOne.mockResolvedValue(notice);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.OWNER));
      ackRepo.insert.mockResolvedValue(undefined);

      await service.acknowledge(ORG_ID, OTHER_USER_ID, NOTICE_ID, makeDto({ noticeVersion: 1 }));

      expect(ackRepo.insert).toHaveBeenCalledWith({
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: null,
        ackedByUserId: OTHER_USER_ID,
        ackedByRole: RoleENUM.OWNER,
        frequency: ConsentFrequencyENUM.ONCE,
      });
      expect(events.sendMessage).toHaveBeenCalledWith(CONSENT_ACKNOWLEDGED, {
        noticeId: NOTICE_ID,
        noticeVersion: 1,
        organizationId: ORG_ID,
        userId: null,
        ackedByUserId: OTHER_USER_ID,
      });
    });

    it('swallows a unique-violation on insert (idempotent double-click) without emitting a duplicate event', async () => {
      const notice = makeNotice({ targetRoles: [] });
      noticeRepo.findOne.mockResolvedValue(notice);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      ackRepo.insert.mockRejectedValue(makeQueryFailedError('23505'));

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).resolves.toBeUndefined();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('rethrows a non-unique-violation error from insert', async () => {
      const notice = makeNotice({ targetRoles: [] });
      noticeRepo.findOne.mockResolvedValue(notice);
      membershipReadRepo.findOne.mockResolvedValue(makeMembership(RoleENUM.MEMBER));
      const boom = new Error('connection reset');
      ackRepo.insert.mockRejectedValue(boom);

      await expect(service.acknowledge(ORG_ID, USER_ID, NOTICE_ID, makeDto())).rejects.toThrow(boom);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
