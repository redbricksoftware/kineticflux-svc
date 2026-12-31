import { BadRequestException, NotFoundException } from '@nestjs/common';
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
const NOTIF_1 = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
const NOTIF_2 = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5d';

/** The cursor is opaque on the wire; tests read it back through the same base64url envelope the service writes. */
function readCursor(cursor: string): { createdAt: string; notificationId: string } {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { createdAt: string; notificationId: string };
}

function makeCursor(payload: { createdAt: unknown; notificationId: unknown }): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function makeNotification(overrides: Partial<Notification> = {}): Notification {
  return {
    notificationId: NOTIF_1,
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
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  take: jest.Mock;
  getRawAndEntities: jest.Mock;
};
type ReadRepoMock = {
  createQueryBuilder: jest.Mock;
  count: jest.Mock;
};
type EventsMock = { sendMessage: jest.Mock; emit: jest.Mock };
type RoleMembershipReadRepoMock = { createQueryBuilder: jest.Mock };
type UserReadRepoMock = { find: jest.Mock };
type MailerMock = { delivers: boolean; send: jest.Mock; sendTemplate: jest.Mock };

function build() {
  const writeRepo: WriteRepoMock = {
    save: jest.fn().mockImplementation((e: Partial<Notification>) => Promise.resolve({ ...makeNotification(), ...e, notificationId: e.notificationId ?? 'new-notif-id', createdAt: new Date() })),
    create: jest.fn().mockImplementation((e: Partial<Notification>) => ({ ...e })),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    findOne: jest.fn().mockResolvedValue(null),
  };
  const qb: QueryBuilderMock = {
    addSelect: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    take: jest.fn(),
    getRawAndEntities: jest.fn().mockResolvedValue({ entities: [], raw: [] }),
  };
  qb.addSelect.mockReturnValue(qb);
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
  const mailer: MailerMock = { delivers: true, send: jest.fn().mockResolvedValue(undefined), sendTemplate: jest.fn().mockResolvedValue(undefined) };

  const svc = new NotificationService(
    writeRepo as unknown as Repository<Notification>,
    readRepo as unknown as Repository<Notification>,
    roleMembershipReadRepo as unknown as Repository<RoleMembership>,
    userReadRepo as unknown as Repository<User>,
    events as unknown as KFEventEmitterV2,
    hub.bus(),
    mailer,
  );

  /**
   * Stages one page of list rows. `exactCreatedAt` is the MICROSECOND-precision
   * string Postgres renders for each row's `createdAt` (roulette 1-5) — the JS
   * `Date` on the entity cannot carry those digits, which is the whole reason
   * the cursor is built from the raw column rather than from `row.createdAt`.
   * Defaults to the entity's own ms-precision value when a test does not care.
   */
  const page = (rows: Notification[], exactCreatedAt: string[] = []): void => {
    qb.getRawAndEntities.mockResolvedValueOnce({
      entities: rows,
      raw: rows.map((row, i) => ({ cursorCreatedAt: exactCreatedAt[i] ?? row.createdAt.toISOString() })),
    });
  };

  return { svc, writeRepo, readRepo, qb, page, events, hub, roleMembershipReadRepo, roleMembershipQb, userReadRepo, mailer };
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
    const { svc, readRepo, qb, page } = build();
    page([makeNotification({ notificationId: NOTIF_1, organizationId: ORG_A, userId: USER_A })]);

    const result = await svc.listForUser(ORG_A, USER_A, {});

    expect(readRepo.createQueryBuilder).toHaveBeenCalledWith('n');
    expect(qb.where).toHaveBeenCalledWith('n.organizationId = :organizationId', { organizationId: ORG_A });
    expect(qb.andWhere).toHaveBeenCalledWith('n.userId = :userId', { userId: USER_A });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].notificationId).toBe(NOTIF_1);
    expect(result.nextCursor).toBeNull();
  });

  it('excludes rows scoped to a different org (org isolation is enforced by the WHERE clause)', async () => {
    const { svc, qb, page } = build();
    // The mocked query builder can't itself filter — this asserts the service
    // wires the (orgId, userId) constraint into the query for EVERY call
    // regardless of which org is requested; real cross-org exclusion is
    // proven against a live DB in test/notifications.e2e-spec.ts.
    page([]);
    const result = await svc.listForUser(ORG_B, USER_A, {});
    expect(qb.where).toHaveBeenCalledWith('n.organizationId = :organizationId', { organizationId: ORG_B });
    expect(result.items).toHaveLength(0);
  });

  it('sets nextCursor when more rows exist than the page limit', async () => {
    const { svc, qb, page } = build();
    page(Array.from({ length: 3 }, (_, i) => makeNotification({ notificationId: `018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b0${i}`, createdAt: new Date(Date.now() - i * 1000) })));

    const result = await svc.listForUser(ORG_A, USER_A, { limit: 2 });

    expect(qb.take).toHaveBeenCalledWith(3); // limit + 1
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).not.toBeNull();
  });

  it('decoding an invalid cursor throws BadRequestException', async () => {
    const { svc } = build();
    await expect(svc.listForUser(ORG_A, USER_A, { cursor: 'not-base64-json!!' })).rejects.toThrow();
  });

  // ─── roulette 1-1: a well-formed ENVELOPE is not a well-formed cursor ──────
  describe('cursor payload validation (roulette 1-1)', () => {
    it('a cursor whose createdAt is not a date 400s instead of reaching the driver as an Invalid Date', async () => {
      const { svc, qb } = build();
      const cursor = makeCursor({ createdAt: 'garbage', notificationId: NOTIF_1 });

      // The pre-fix path passed the typeof-string check, built `new Date('garbage')`
      // and handed that Invalid Date to Postgres as a query parameter — a 500.
      await expect(svc.listForUser(ORG_A, USER_A, { cursor })).rejects.toThrow(BadRequestException);
      // Nothing reached the database: the keyset predicate was never even added.
      expect(qb.getRawAndEntities).not.toHaveBeenCalled();
    });

    it('a cursor whose notificationId is not a uuid 400s (it is compared against a uuid column)', async () => {
      const { svc, qb } = build();
      const cursor = makeCursor({ createdAt: '2026-07-09T12:00:00.000Z', notificationId: 'not-a-uuid' });

      await expect(svc.listForUser(ORG_A, USER_A, { cursor })).rejects.toThrow(BadRequestException);
      expect(qb.getRawAndEntities).not.toHaveBeenCalled();
    });

    it('a cursor this service itself issued still round-trips (negative control for the two rejections above)', async () => {
      const { svc, qb, page } = build();
      page(Array.from({ length: 2 }, (_, i) => makeNotification({ notificationId: i === 0 ? NOTIF_1 : NOTIF_2 })));
      const issued = (await svc.listForUser(ORG_A, USER_A, { limit: 1 })).nextCursor;
      expect(issued).not.toBeNull();

      page([]);
      await expect(svc.listForUser(ORG_A, USER_A, { cursor: issued as string })).resolves.toEqual({ items: [], nextCursor: null });
      expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('n.createdAt'), expect.objectContaining({ cId: NOTIF_1 }));
    });
  });

  // ─── roulette 1-5: the cursor must carry the row's EXACT timestamp ─────────
  describe('cursor precision (roulette 1-5)', () => {
    it('encodes the microsecond-precision createdAt Postgres returns, not the millisecond-truncated JS Date', async () => {
      const { svc, qb, page } = build();
      // Postgres stamps `now()` with microseconds; the pg driver truncates to ms
      // when it hydrates the JS Date, so a cursor built from `row.createdAt`
      // points at an instant EARLIER than the row it came from — and every
      // same-millisecond neighbour in between is skipped on the next page.
      page([makeNotification({ notificationId: NOTIF_1 }), makeNotification({ notificationId: NOTIF_2 })], ['2026-07-09T12:00:00.123456Z', '2026-07-09T12:00:00.123001Z']);

      const result = await svc.listForUser(ORG_A, USER_A, { limit: 1 });

      expect(qb.addSelect).toHaveBeenCalledWith(expect.stringContaining('createdAt'), 'cursorCreatedAt');
      expect(readCursor(result.nextCursor as string)).toEqual({ createdAt: '2026-07-09T12:00:00.123456Z', notificationId: NOTIF_1 });
    });

    it('falls back to the entity timestamp when the raw column is unexpectedly absent', async () => {
      const { svc, qb } = build();
      const rows = [makeNotification({ notificationId: NOTIF_1, createdAt: new Date('2026-07-09T12:00:00.123Z') }), makeNotification({ notificationId: NOTIF_2 })];
      qb.getRawAndEntities.mockResolvedValueOnce({ entities: rows, raw: [{}, {}] });

      const result = await svc.listForUser(ORG_A, USER_A, { limit: 1 });

      expect(readCursor(result.nextCursor as string).createdAt).toBe('2026-07-09T12:00:00.123Z');
    });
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

  // ─── roulette 1-6: the WRITE carries the tenant predicate, not just the read ─
  it('scopes the UPDATE itself by org+user, not by primary key alone', async () => {
    const { svc, writeRepo } = build();
    writeRepo.findOne.mockResolvedValueOnce(makeNotification({ readAt: null }));

    await svc.markRead(ORG_A, USER_A, NOTIF_1);

    // A PK-only criteria object is TOCTOU-safe only because the findOne above
    // happened to be scoped; the write must defend itself (and it is what lets
    // `notifications` sit in the dev org-filter guard's TENANT_SCOPED_TABLES).
    const anyDate: unknown = expect.any(Date);
    expect(writeRepo.update).toHaveBeenCalledWith({ notificationId: NOTIF_1, organizationId: ORG_A, userId: USER_A }, { readAt: anyDate });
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
