import { In, Repository } from 'typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import type { RoleMembership, User } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';
import { deriveBillingEventKey, NotificationService } from './notification.service.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER_1 = '11111111-1111-1111-1111-111111111111';
const USER_2 = '22222222-2222-2222-2222-222222222222';

function makeDto(overrides: Partial<BillingEventDTO> = {}): BillingEventDTO {
  return {
    organizationId: ORG_A,
    type: NotificationTypeENUM.CREDIT_THRESHOLD,
    title: 'Flux credits below 20%',
    body: 'Your organization has used 82% of its monthly Flux credit allotment.',
    ...overrides,
  };
}

type WriteRepoMock = { save: jest.Mock; create: jest.Mock };
type ReadRepoMock = { createQueryBuilder: jest.Mock; count: jest.Mock };
type RoleMembershipQbMock = { innerJoin: jest.Mock; where: jest.Mock; andWhere: jest.Mock; select: jest.Mock; getRawMany: jest.Mock };
type RoleMembershipReadRepoMock = { createQueryBuilder: jest.Mock };
type UserReadRepoMock = { find: jest.Mock };
type MailerMock = { send: jest.Mock; sendTemplate: jest.Mock };
type EventsMock = { sendMessage: jest.Mock; emit: jest.Mock };

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: USER_1,
    emailOrUserName: 'user1@example.com',
    notificationPreferences: undefined,
    ...overrides,
  } as User;
}

/** Convenience: the shape `filterToOrgMembers`/`resolveDefaultBillingEventRecipients` read off `getRawMany()`. */
function memberRows(...userIds: string[]): { userId: string }[] {
  return userIds.map((userId) => ({ userId }));
}

function build() {
  const writeRepo: WriteRepoMock = {
    save: jest.fn().mockImplementation((e: Partial<Notification>) => Promise.resolve({ notificationId: `notif-${Math.random()}`, createdAt: new Date(), readAt: null, ...e })),
    create: jest.fn().mockImplementation((e: Partial<Notification>) => ({ ...e })),
  };
  const readRepo: ReadRepoMock = { createQueryBuilder: jest.fn(), count: jest.fn() };

  const roleMembershipQb: RoleMembershipQbMock = {
    innerJoin: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    select: jest.fn(),
    // Default: no rows. Every test that supplies explicit recipientUserIds and
    // expects them to be TREATED AS VALID must mock getRawMany to echo them
    // back — this is `filterToOrgMembers`'s "is an active org member" check,
    // which every explicit-recipientUserIds call now goes through.
    getRawMany: jest.fn().mockResolvedValue([]),
  };
  roleMembershipQb.innerJoin.mockReturnValue(roleMembershipQb);
  roleMembershipQb.where.mockReturnValue(roleMembershipQb);
  roleMembershipQb.andWhere.mockReturnValue(roleMembershipQb);
  roleMembershipQb.select.mockReturnValue(roleMembershipQb);
  const roleMembershipReadRepo: RoleMembershipReadRepoMock = { createQueryBuilder: jest.fn().mockReturnValue(roleMembershipQb) };

  const userReadRepo: UserReadRepoMock = { find: jest.fn().mockResolvedValue([]) };
  const mailer: MailerMock = { send: jest.fn().mockResolvedValue(undefined), sendTemplate: jest.fn().mockResolvedValue(undefined) };
  const events: EventsMock = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) };
  const hub = new FakeFanoutHub();

  // SVC-BUG-111: the fan-out now runs inside `notificationsRepo.manager.transaction`
  // and claims each (event, recipient) pair through `billing_event_deliveries`.
  // The fake manager reproduces the ON CONFLICT arbiter's OBSERVABLE contract:
  // a key returns a row the first time (claim won -> deliver) and nothing after
  // (duplicate -> suppress). `create`/`save` forward to the same writeRepo mocks
  // every existing assertion already reads.
  const claimedKeys = new Set<string>();
  const claimCalls: Array<{ organizationId: string; eventKey: string; recipientKey: string }> = [];
  const mgrQuery = jest.fn().mockImplementation((_sql: string, params: unknown[]) => {
    const [organizationId, eventKey, recipientKey] = params as [string, string, string];
    claimCalls.push({ organizationId, eventKey, recipientKey });
    const composite = `${organizationId}|${eventKey}|${recipientKey}`;
    if (claimedKeys.has(composite)) return Promise.resolve([]);
    claimedKeys.add(composite);
    return Promise.resolve([{ id: `claim-${claimedKeys.size}` }]);
  });
  const txManager = {
    query: mgrQuery,
    create: jest.fn().mockImplementation((_target: unknown, e: Partial<Notification>): unknown => writeRepo.create(e) as unknown),
    save: jest.fn().mockImplementation((e: Partial<Notification>): Promise<unknown> => writeRepo.save(e) as Promise<unknown>),
  };
  const transaction = jest.fn().mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb(txManager));
  (writeRepo as unknown as { manager: unknown }).manager = { transaction };

  const svc = new NotificationService(
    writeRepo as unknown as Repository<Notification>,
    readRepo as unknown as Repository<Notification>,
    roleMembershipReadRepo as unknown as Repository<RoleMembership>,
    userReadRepo as unknown as Repository<User>,
    events as unknown as KFEventEmitterV2,
    hub.bus(),
    mailer,
  );

  return { svc, writeRepo, roleMembershipReadRepo, roleMembershipQb, userReadRepo, mailer, events, hub, claimCalls, transaction };
}

describe('NotificationService.emitBillingEvent', () => {
  it('creates one in-app row per explicit recipientUserIds entry that is a validated org member', async () => {
    const { svc, writeRepo, roleMembershipReadRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1, USER_2));

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1, USER_2] }));

    expect(result.created).toBe(2);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
    expect(roleMembershipReadRepo.createQueryBuilder).toHaveBeenCalledWith('rm');
  });

  it('when recipientUserIds is omitted, resolves the default recipient set (org ORG_BUDGET_MANAGE holders) and creates a row for each', async () => {
    const { svc, writeRepo, roleMembershipReadRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1, USER_2));

    const result = await svc.emitBillingEvent(makeDto());

    expect(roleMembershipReadRepo.createQueryBuilder).toHaveBeenCalledWith('rm');
    expect(roleMembershipQb.andWhere).toHaveBeenCalledWith(expect.stringContaining('permissionENUM'), { perm: 'ORG_BUDGET_MANAGE' });
    expect(result.created).toBe(2);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
  });

  it('when recipientUserIds is an empty array, still resolves the default recipient set', async () => {
    const { svc, roleMembershipReadRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [] }));

    expect(roleMembershipReadRepo.createQueryBuilder).toHaveBeenCalled();
    expect(result.created).toBe(1);
  });

  describe('org-membership defense-in-depth (explicit recipientUserIds)', () => {
    it('drops an explicit recipientUserIds entry that is NOT an active member of dto.organizationId — no row, no email — while serving the valid member in the same list', async () => {
      const { svc, writeRepo, userReadRepo, mailer, roleMembershipQb } = build();
      // Only USER_1 comes back as an active member of ORG_A; USER_2 is a real
      // user (e.g. a member of a different org, or a compromised/mixed-up
      // caller input) but is NOT a member here.
      roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
      userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, emailOrUserName: 'member@example.com', notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

      const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1, USER_2] }));

      expect(result.created).toBe(1);
      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      expect(writeRepo.create).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_1 }));
      expect(writeRepo.create).not.toHaveBeenCalledWith(expect.objectContaining({ userId: USER_2 }));
      // The email lookup only ever sees the validated (post-filter) set.
      expect(userReadRepo.find).toHaveBeenCalledWith({ where: { userId: In([USER_1]) } });
      expect(mailer.send).toHaveBeenCalledTimes(1);
      expect(mailer.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'member@example.com' }));
    });

    it('queries membership scoped to dto.organizationId with the exact requested userIds', async () => {
      const { svc, roleMembershipQb } = build();
      roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));

      await svc.emitBillingEvent(makeDto({ organizationId: ORG_A, recipientUserIds: [USER_1, USER_2] }));

      expect(roleMembershipQb.where).toHaveBeenCalledWith(expect.stringContaining('organizationId'), { organizationId: ORG_A });
      expect(roleMembershipQb.andWhere).toHaveBeenCalledWith(expect.stringContaining('isActive'));
      expect(roleMembershipQb.andWhere).toHaveBeenCalledWith(expect.stringContaining('userId'), { userIds: [USER_1, USER_2] });
    });

    it('every explicit recipientUserIds entry being a non-member results in zero rows and zero emails (request still succeeds)', async () => {
      const { svc, writeRepo, mailer, roleMembershipQb } = build();
      roleMembershipQb.getRawMany.mockResolvedValueOnce([]); // neither is a member

      const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1, USER_2] }));

      expect(result.created).toBe(0);
      expect(writeRepo.save).not.toHaveBeenCalled();
      expect(mailer.send).not.toHaveBeenCalled();
    });
  });

  it('sends email to a resolved recipient only when their NotificationPreferences.emailEnabled is true', async () => {
    const { svc, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, emailOrUserName: 'enabled@example.com', notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    const anyString: unknown = expect.any(String);
    expect(mailer.send).toHaveBeenCalledWith({ to: 'enabled@example.com', subject: 'Flux credits below 20%', body: anyString });
  });

  it('does NOT send email when NotificationPreferences.emailEnabled is missing (sane default = opt-out per spec)', async () => {
    const { svc, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: undefined })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does NOT send email when NotificationPreferences.emailEnabled is explicitly false', async () => {
    const { svc, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: false } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does NOT send email when the event type is in the recipient disabledTypes', async () => {
    const { svc, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: true, disabledTypes: [NotificationTypeENUM.CREDIT_THRESHOLD] } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1], type: NotificationTypeENUM.CREDIT_THRESHOLD }));

    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('always emails dto.emailRecipients (explicit raw addresses have no user record to gate on)', async () => {
    const { svc, mailer } = build();

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [], emailRecipients: ['ops@example.com'] }));

    const anyString: unknown = expect.any(String);
    expect(mailer.send).toHaveBeenCalledWith({ to: 'ops@example.com', subject: anyString, body: anyString });
  });

  it('still creates in-app rows and returns a result when the mailer throws (best-effort email, never fails the fan-out)', async () => {
    const { svc, writeRepo, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);
    mailer.send.mockRejectedValueOnce(new Error('SES unavailable'));

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(result.created).toBe(1);
    expect(writeRepo.save).toHaveBeenCalledTimes(1);
  });

  it('deduplicates when a resolved recipient email address matches an explicit emailRecipients entry', async () => {
    const { svc, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, emailOrUserName: 'dup@example.com', notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1], emailRecipients: ['dup@example.com'] }));

    expect(mailer.send).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// SVC-BUG-111 — idempotent, transactional billing-event fan-out
// ---------------------------------------------------------------------------
describe('emitBillingEvent idempotency (SVC-BUG-111)', () => {
  it('a producer retry of the SAME event creates no second row and sends no second email', async () => {
    const { svc, writeRepo, userReadRepo, mailer, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValue(memberRows(USER_1));
    userReadRepo.find.mockResolvedValue([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

    const dto = makeDto({ recipientUserIds: [USER_1] });
    const first = await svc.emitBillingEvent(dto);
    // token-svc re-signs each retry with a fresh HMAC nonce, so the replay guard
    // never fires — the body itself is byte-identical, which is what we dedupe on.
    const retry = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(first.created).toBe(1);
    expect(retry.created).toBe(0);
    expect(writeRepo.save).toHaveBeenCalledTimes(1);
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('suppresses a duplicate explicit-address email too (no user row to dedupe through)', async () => {
    const { svc, mailer } = build();

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [], emailRecipients: ['ops@example.com'] }));
    await svc.emitBillingEvent(makeDto({ recipientUserIds: [], emailRecipients: ['ops@example.com'] }));

    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('a recipient ADDED between attempts still gets a first delivery (recipient set is not part of the event key)', async () => {
    const { svc, writeRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1));
    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1, USER_2));
    const second = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1, USER_2] }));

    // USER_1 suppressed, USER_2 delivered.
    expect(second.created).toBe(1);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
    expect(((writeRepo.save.mock.calls[1] as unknown[])[0] as { userId: string }).userId).toBe(USER_2);
  });

  it('a DIFFERENT event to the same recipient is not suppressed', async () => {
    const { svc, writeRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValue(memberRows(USER_1));

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));
    const other = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1], body: 'Your organization has used 95% of its monthly Flux credit allotment.' }));

    expect(other.created).toBe(1);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
  });

  it('claims every recipient under ONE event key, inside ONE transaction, namespacing raw addresses', async () => {
    const { svc, claimCalls, transaction, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce(memberRows(USER_1, USER_2));

    const dto = makeDto({ recipientUserIds: [USER_1, USER_2], emailRecipients: ['ops@example.com'] });
    await svc.emitBillingEvent(dto);

    // The fan-out is atomic — previously rows were created one-by-one with no
    // transaction, so a mid-fan-out failure notified a prefix of the recipients.
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(claimCalls).toHaveLength(3);
    expect(new Set(claimCalls.map((c) => c.eventKey)).size).toBe(1);
    expect(claimCalls.map((c) => c.recipientKey)).toEqual([USER_1, USER_2, 'email:ops@example.com']);
    // A raw address can never collide with a userId claim.
    expect(claimCalls[2].recipientKey.startsWith('email:')).toBe(true);
    expect(claimCalls.every((c) => c.organizationId === ORG_A)).toBe(true);
  });

  it('emits + publishes exactly once per CREATED row, never for a suppressed duplicate', async () => {
    const { svc, events, hub, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValue(memberRows(USER_1));

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));
    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(events.sendMessage).toHaveBeenCalledTimes(1);
    expect(events.sendMessage).toHaveBeenCalledWith('notification.created', expect.objectContaining({ userId: USER_1, organizationId: ORG_A }));
    expect(hub.published).toHaveLength(1);
  });
});

describe('deriveBillingEventKey (SVC-BUG-111)', () => {
  it('is stable across a byte-identical retry', () => {
    expect(deriveBillingEventKey(makeDto())).toBe(deriveBillingEventKey(makeDto()));
  });

  it('is insensitive to `data` key ORDER but sensitive to `data` VALUES', () => {
    const a = deriveBillingEventKey(makeDto({ data: { thresholdPercent: 80, remainingCredits: 12 } }));
    const b = deriveBillingEventKey(makeDto({ data: { remainingCredits: 12, thresholdPercent: 80 } }));
    const c = deriveBillingEventKey(makeDto({ data: { remainingCredits: 11, thresholdPercent: 80 } }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('ignores the recipient set (recipient identity lives in the claim, not the event key)', () => {
    expect(deriveBillingEventKey(makeDto({ recipientUserIds: [USER_1] }))).toBe(deriveBillingEventKey(makeDto({ recipientUserIds: [USER_1, USER_2], emailRecipients: ['ops@example.com'] })));
  });

  it('separates orgs and types', () => {
    expect(deriveBillingEventKey(makeDto())).not.toBe(deriveBillingEventKey(makeDto({ organizationId: '99999999-9999-9999-9999-999999999999' })));
    expect(deriveBillingEventKey(makeDto())).not.toBe(deriveBillingEventKey(makeDto({ type: NotificationTypeENUM.CREDIT_CUTOFF })));
  });

  it('PREFERS the DECLARED BillingEventDTO.eventId — the cross-repo half that has now landed (roulette 1-8)', () => {
    const eventId = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
    expect(deriveBillingEventKey(makeDto({ eventId }))).toBe(`id:${eventId}`);
    // Same id, different content -> still ONE event: the declared field is
    // authoritative, which is what makes token-svc retries exact rather than
    // content-hash-approximate.
    expect(deriveBillingEventKey(makeDto({ eventId, body: 'reworded' }))).toBe(`id:${eventId}`);
    // ...and it outranks the legacy `data` bag when a caller supplies both.
    expect(deriveBillingEventKey(makeDto({ eventId, data: { eventId: 'legacy-bag-id' } }))).toBe(`id:${eventId}`);
  });

  it('PREFERS a producer-supplied event id over the content hash (the cross-repo half lands here)', () => {
    const withId = makeDto({ data: { eventId: 'credit-alert-7f3a' } });
    expect(deriveBillingEventKey(withId)).toBe('id:credit-alert-7f3a');
    // Same producer id, different body -> still ONE event (the id is authoritative).
    expect(deriveBillingEventKey(makeDto({ data: { eventId: 'credit-alert-7f3a' }, body: 'reworded' }))).toBe('id:credit-alert-7f3a');
    expect(deriveBillingEventKey(makeDto()).startsWith('sha256:')).toBe(true);
  });
});
