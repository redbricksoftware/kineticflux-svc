import { NotFoundException } from '@nestjs/common';
import { IsNull, Repository } from 'typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { RoleMembership, User } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { NotificationService } from './notification.service.js';
import { notificationFanoutChannel } from '../../shared/eventing/fanout.constants.js';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const USER_A = '11111111-1111-1111-1111-111111111111';

function makeNotification(overrides: Partial<Notification> = {}): Notification {
  return {
    notificationId: 'notif-1',
    organizationId: ORG_A,
    userId: USER_A,
    type: NotificationTypeENUM.CREDIT_THRESHOLD,
    title: 'Flux credits below 20%',
    body: 'Your organization has used 82% of its monthly Flux credit allotment.',
    data: {},
    readAt: null,
    createdAt: new Date('2026-07-09T12:00:00.000Z'),
    ...overrides,
  } as Notification;
}

// Plain jest.Mock bags so `expect(repo.x)` / `expect(events.x)` don't trip
// unbound-method; cast to the real types only at the NotificationService boundary.
type WriteRepoMock = {
  save: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  findOne: jest.Mock;
};
type QueryBuilderMock = {
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  take: jest.Mock;
  getMany: jest.Mock;
};
type ReadRepoMock = {
  createQueryBuilder: jest.Mock;
  count: jest.Mock;
};
type EventsMock = { sendMessage: jest.Mock; emit: jest.Mock };
type RoleMembershipReadRepoMock = { createQueryBuilder: jest.Mock };
type UserReadRepoMock = { find: jest.Mock };
type MailerMock = { send: jest.Mock; sendTemplate: jest.Mock };

function build() {
  const writeRepo: WriteRepoMock = {
    save: jest.fn().mockImplementation((e: Partial<Notification>) => Promise.resolve({ ...makeNotification(), ...e, notificationId: e.notificationId ?? 'new-notif-id', createdAt: new Date() })),
    create: jest.fn().mockImplementation((e: Partial<Notification>) => ({ ...e })),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
  };
  const qb: QueryBuilderMock = {
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    take: jest.fn(),
    getMany: jest.fn().mockResolvedValue([]),
  };
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  qb.orderBy.mockReturnValue(qb);
  qb.addOrderBy.mockReturnValue(qb);
  qb.take.mockReturnValue(qb);
  const readRepo: ReadRepoMock = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    count: jest.fn().mockResolvedValue(0),
  };
  const events: EventsMock = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };
  const hub = new FakeFanoutHub();
  const roleMembershipQb = { innerJoin: jest.fn(), where: jest.fn(), andWhere: jest.fn(), select: jest.fn(), getRawMany: jest.fn().mockResolvedValue([]) };
  roleMembershipQb.innerJoin.mockReturnValue(roleMembershipQb);
  roleMembershipQb.where.mockReturnValue(roleMembershipQb);
  roleMembershipQb.andWhere.mockReturnValue(roleMembershipQb);
  roleMembershipQb.select.mockReturnValue(roleMembershipQb);
  const roleMembershipReadRepo: RoleMembershipReadRepoMock = { createQueryBuilder: jest.fn().mockReturnValue(roleMembershipQb) };
  const userReadRepo: UserReadRepoMock = { find: jest.fn().mockResolvedValue([]) };
  const mailer: MailerMock = { send: jest.fn().mockResolvedValue(undefined), sendTemplate: jest.fn().mockResolvedValue(undefined) };

  const svc = new NotificationService(
    writeRepo as unknown as Repository<Notification>,
    readRepo as unknown as Repository<Notification>,
    roleMembershipReadRepo as unknown as Repository<RoleMembership>,
    userReadRepo as unknown as Repository<User>,
    events as unknown as KFEventEmitterV2,
    hub.bus(),
    mailer,
  );
  return { svc, writeRepo, readRepo, qb, events, hub, roleMembershipReadRepo, roleMembershipQb, userReadRepo, mailer };
}

describe('NotificationService.create', () => {
  it('persists a new notification, emits notification.created, and fans the bell frame out cluster-wide', async () => {
    const { svc, writeRepo, events, hub } = build();

    const row = await svc.create({
      organizationId: ORG_A,
      userId: USER_A,
      type: NotificationTypeENUM.CREDIT_THRESHOLD,
      title: 'Flux credits below 20%',
      body: 'Your organization has used 82% of its monthly Flux credit allotment.',
      data: { thresholdPercent: 80 },
    });

    expect(writeRepo.save).toHaveBeenCalledTimes(1);
    expect(row.organizationId).toBe(ORG_A);
    expect(row.userId).toBe(USER_A);
    expect(row.readAt).toBeNull();

    expect(events.sendMessage).toHaveBeenCalledWith('notification.created', expect.objectContaining({ organizationId: ORG_A, userId: USER_A }));

    // ADR 2026-08-02 (P1): published on the recipient's OWN channel, so the pod
    // holding their EventSource gets it even though this pod handled the write.
    expect(hub.published).toHaveLength(1);
    expect(hub.published[0].channel).toBe(notificationFanoutChannel(USER_A));
    expect(hub.published[0].payload).toMatchObject({ type: 'notification.created', notification: { userId: USER_A, organizationId: ORG_A } });
  });

  it('publishes on the recipient channel only — never a shared or per-org one', async () => {
    const { svc, hub } = build();
    const OTHER_USER = '22222222-2222-2222-2222-222222222222';

    await svc.create({ organizationId: ORG_A, userId: OTHER_USER, type: NotificationTypeENUM.CREDIT_CUTOFF, title: 't', body: 'b' });

    expect(hub.published.map((p) => p.channel)).toEqual([notificationFanoutChannel(OTHER_USER)]);
  });

  it('defaults data to {} when omitted', async () => {
    const { svc, writeRepo } = build();
    await svc.create({ organizationId: ORG_A, userId: USER_A, type: NotificationTypeENUM.CREDIT_CUTOFF, title: 't', body: 'b' });
    expect(writeRepo.create).toHaveBeenCalledWith(expect.objectContaining({ data: {} }));
  });
});

describe('NotificationService.listForUser', () => {
  it('returns { items, nextCursor } scoped to (orgId, userId)', async () => {
    const { svc, readRepo, qb } = build();
    const row = makeNotification({ notificationId: 'n1', organizationId: ORG_A, userId: USER_A });
    qb.getMany.mockResolvedValueOnce([row]);

    const result = await svc.listForUser(ORG_A, USER_A, {});

    expect(readRepo.createQueryBuilder).toHaveBeenCalledWith('n');
    expect(qb.where).toHaveBeenCalledWith('n.organizationId = :organizationId', { organizationId: ORG_A });
    expect(qb.andWhere).toHaveBeenCalledWith('n.userId = :userId', { userId: USER_A });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].notificationId).toBe('n1');
    expect(result.nextCursor).toBeNull();
  });

  it('excludes rows scoped to a different org (org isolation is enforced by the WHERE clause)', async () => {
    const { svc, qb } = build();
    // The mocked query builder can't itself filter — this asserts the service
    // wires the (orgId, userId) constraint into the query for EVERY call
    // regardless of which org is requested; real cross-org exclusion is
    // proven against a live DB in test/notifications.e2e-spec.ts.
    qb.getMany.mockResolvedValueOnce([]);
    const result = await svc.listForUser(ORG_B, USER_A, {});
    expect(qb.where).toHaveBeenCalledWith('n.organizationId = :organizationId', { organizationId: ORG_B });
    expect(result.items).toHaveLength(0);
  });

  it('sets nextCursor when more rows exist than the page limit', async () => {
    const { svc, qb } = build();
    const rows = Array.from({ length: 3 }, (_, i) => makeNotification({ notificationId: `n${i}`, createdAt: new Date(Date.now() - i * 1000) }));
    qb.getMany.mockResolvedValueOnce(rows);

    const result = await svc.listForUser(ORG_A, USER_A, { limit: 2 });

    expect(qb.take).toHaveBeenCalledWith(3); // limit + 1
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).not.toBeNull();
  });

  it('decoding an invalid cursor throws BadRequestException', async () => {
    const { svc } = build();
    await expect(svc.listForUser(ORG_A, USER_A, { cursor: 'not-base64-json!!' })).rejects.toThrow();
  });
});

describe('NotificationService.unreadCount', () => {
  it('counts readAt IS NULL rows scoped to org+user', async () => {
    const { svc, readRepo } = build();
    readRepo.count.mockResolvedValueOnce(3);

    const count = await svc.unreadCount(ORG_A, USER_A);

    expect(count).toBe(3);
    expect(readRepo.count).toHaveBeenCalledWith({ where: { organizationId: ORG_A, userId: USER_A, readAt: IsNull() } });
  });
});

describe('NotificationService.markRead', () => {
  it('sets readAt and emits notification.read when transitioning from unread', async () => {
    const { svc, writeRepo, events } = build();
    const row = makeNotification({ readAt: null });
    writeRepo.findOne.mockResolvedValueOnce(row);

    const result = await svc.markRead(ORG_A, USER_A, row.notificationId);

    expect(writeRepo.update).toHaveBeenCalledTimes(1);
    expect(result.readAt).not.toBeNull();
    expect(events.sendMessage).toHaveBeenCalledWith('notification.read', expect.objectContaining({ notificationId: row.notificationId }));
  });

  it('throws NotFoundException when the row is not found for this org+user (never 403 — no existence leak)', async () => {
    const { svc, writeRepo } = build();
    writeRepo.findOne.mockResolvedValueOnce(null);

    await expect(svc.markRead(ORG_A, USER_A, 'missing')).rejects.toThrow(NotFoundException);
  });

  it('is idempotent — no duplicate write/emit when already read', async () => {
    const { svc, writeRepo, events } = build();
    const already = makeNotification({ readAt: new Date('2026-07-01T00:00:00.000Z') });
    writeRepo.findOne.mockResolvedValueOnce(already);

    const result = await svc.markRead(ORG_A, USER_A, already.notificationId);

    expect(writeRepo.update).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
    expect(result.readAt).toBe('2026-07-01T00:00:00.000Z');
  });
});

describe('NotificationService.markAllRead', () => {
  it('marks all unread rows read for org+user and emits notification.read_all', async () => {
    const { svc, writeRepo, events } = build();
    writeRepo.update.mockResolvedValueOnce({ affected: 4 });

    const result = await svc.markAllRead(ORG_A, USER_A);

    expect(result.updated).toBe(4);
    expect(events.sendMessage).toHaveBeenCalledWith('notification.read_all', expect.objectContaining({ organizationId: ORG_A, userId: USER_A, updated: 4 }));
  });

  it('does not emit when there was nothing to update', async () => {
    const { svc, writeRepo, events } = build();
    writeRepo.update.mockResolvedValueOnce({ affected: 0 });

    const result = await svc.markAllRead(ORG_A, USER_A);

    expect(result.updated).toBe(0);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });
});
