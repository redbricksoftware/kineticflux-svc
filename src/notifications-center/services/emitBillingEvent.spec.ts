import { Repository } from 'typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import type { RoleMembership, User } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { NotificationSseService } from './notificationSse.service.js';
import { NotificationService } from './notification.service.js';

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
type MailerMock = { send: jest.Mock };
type EventsMock = { sendMessage: jest.Mock; emit: jest.Mock };
type SseMock = { emit: jest.Mock; subscribe: jest.Mock; unsubscribe: jest.Mock };

function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: USER_1,
    emailOrUserName: 'user1@example.com',
    notificationPreferences: undefined,
    ...overrides,
  } as User;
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
    getRawMany: jest.fn().mockResolvedValue([]),
  };
  roleMembershipQb.innerJoin.mockReturnValue(roleMembershipQb);
  roleMembershipQb.where.mockReturnValue(roleMembershipQb);
  roleMembershipQb.andWhere.mockReturnValue(roleMembershipQb);
  roleMembershipQb.select.mockReturnValue(roleMembershipQb);
  const roleMembershipReadRepo: RoleMembershipReadRepoMock = { createQueryBuilder: jest.fn().mockReturnValue(roleMembershipQb) };

  const userReadRepo: UserReadRepoMock = { find: jest.fn().mockResolvedValue([]) };
  const mailer: MailerMock = { send: jest.fn().mockResolvedValue(undefined) };
  const events: EventsMock = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) };
  const sse: SseMock = { emit: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn() };

  const svc = new NotificationService(
    writeRepo as unknown as Repository<Notification>,
    readRepo as unknown as Repository<Notification>,
    roleMembershipReadRepo as unknown as Repository<RoleMembership>,
    userReadRepo as unknown as Repository<User>,
    events as unknown as KFEventEmitterV2,
    sse as unknown as NotificationSseService,
    mailer,
  );

  return { svc, writeRepo, roleMembershipReadRepo, roleMembershipQb, userReadRepo, mailer, events };
}

describe('NotificationService.emitBillingEvent', () => {
  it('creates one in-app row per explicit recipientUserIds entry and does not query default recipients', async () => {
    const { svc, writeRepo, roleMembershipReadRepo } = build();

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1, USER_2] }));

    expect(result.created).toBe(2);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
    expect(roleMembershipReadRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('when recipientUserIds is omitted, resolves the default recipient set (org ORG_BUDGET_MANAGE holders) and creates a row for each', async () => {
    const { svc, writeRepo, roleMembershipReadRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce([{ userId: USER_1 }, { userId: USER_2 }]);

    const result = await svc.emitBillingEvent(makeDto());

    expect(roleMembershipReadRepo.createQueryBuilder).toHaveBeenCalledWith('rm');
    expect(roleMembershipQb.andWhere).toHaveBeenCalledWith(expect.stringContaining('permissionENUM'), { perm: 'ORG_BUDGET_MANAGE' });
    expect(result.created).toBe(2);
    expect(writeRepo.save).toHaveBeenCalledTimes(2);
  });

  it('when recipientUserIds is an empty array, still resolves the default recipient set', async () => {
    const { svc, roleMembershipReadRepo, roleMembershipQb } = build();
    roleMembershipQb.getRawMany.mockResolvedValueOnce([{ userId: USER_1 }]);

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [] }));

    expect(roleMembershipReadRepo.createQueryBuilder).toHaveBeenCalled();
    expect(result.created).toBe(1);
  });

  it('sends email to a resolved recipient only when their NotificationPreferences.emailEnabled is true', async () => {
    const { svc, userReadRepo, mailer } = build();
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, emailOrUserName: 'enabled@example.com', notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    const anyString: unknown = expect.any(String);
    expect(mailer.send).toHaveBeenCalledWith({ to: 'enabled@example.com', subject: 'Flux credits below 20%', body: anyString });
  });

  it('does NOT send email when NotificationPreferences.emailEnabled is missing (sane default = opt-out per spec)', async () => {
    const { svc, userReadRepo, mailer } = build();
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: undefined })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does NOT send email when NotificationPreferences.emailEnabled is explicitly false', async () => {
    const { svc, userReadRepo, mailer } = build();
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: false } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does NOT send email when the event type is in the recipient disabledTypes', async () => {
    const { svc, userReadRepo, mailer } = build();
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
    const { svc, writeRepo, userReadRepo, mailer } = build();
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);
    mailer.send.mockRejectedValueOnce(new Error('SES unavailable'));

    const result = await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1] }));

    expect(result.created).toBe(1);
    expect(writeRepo.save).toHaveBeenCalledTimes(1);
  });

  it('deduplicates when a resolved recipient email address matches an explicit emailRecipients entry', async () => {
    const { svc, userReadRepo, mailer } = build();
    userReadRepo.find.mockResolvedValueOnce([makeUser({ userId: USER_1, emailOrUserName: 'dup@example.com', notificationPreferences: { emailEnabled: true, disabledTypes: [] } })]);

    await svc.emitBillingEvent(makeDto({ recipientUserIds: [USER_1], emailRecipients: ['dup@example.com'] }));

    expect(mailer.send).toHaveBeenCalledTimes(1);
  });
});
