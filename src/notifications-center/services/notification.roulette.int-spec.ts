/**
 * Real-Postgres integration coverage for the roulette fixes in
 * NotificationService that a mocked repository CANNOT prove.
 *
 *  - 1-3 (the claim arbiter): `emitBillingEvent.spec.ts` fakes `mgr.query` with
 *    a Set that hand-codes "first call wins, later calls return []". That proves
 *    the fan-out's decisions GIVEN those semantics and nothing about whether
 *    Postgres agrees with them — the conditional
 *    `ON CONFLICT … DO UPDATE … WHERE claimedAt < NOW() - make_interval(hours => $4)
 *    RETURNING` is the most subtle SQL in the module and had zero real coverage
 *    (the e2e spec never retries). This is the repo's own documented hazard: a
 *    mocked query once accepted a lock key with a literal NUL that Postgres
 *    rejected. Here the statement runs for real, including the staleness
 *    refresh, its negative control (aged but still INSIDE the window), and two
 *    genuinely concurrent deliveries racing the unique constraint.
 *
 *  - 1-5 (cursor precision): microseconds only exist in the database. A JS Date
 *    cannot hold them, so no unit test can express the same-millisecond page
 *    boundary this fixes.
 *
 *  - 1-6/1-7 (org-scoping): the dev org-filter guard is installed here on the
 *    REAL DataSource, so the newly-registered `notifications` /
 *    `billing_event_deliveries` entries are exercised against real statements
 *    rather than the guard spec's fake query runner.
 *
 *  - 1-4 (the prune): its DELETE, its `$1::interval` cast and its @cross-org
 *    marker all meet Postgres and the guard here for the first time.
 *
 * Connects to the configured, already-migrated `kineticflux_svc_test` DB.
 * Mirrors flow.service.roulette.int-spec.ts / triggerCrud.roulette.int-spec.ts.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import { Organization, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { FakeFanoutHub } from '../../../test-support/fakeFanoutBus.js';
import { BillingEventDeliveriesPruneScheduler } from '../schedulers/billing-event-deliveries-prune.scheduler.js';
import { BILLING_EVENT_DEDUPE_WINDOW_HOURS, NotificationService } from './notification.service.js';

let moduleRef: TestingModule;
let ds: DataSource;
let notificationRepo: Repository<Notification>;
let orgRepo: Repository<Organization>;
let userRepo: Repository<User>;
let roleMembershipRepo: Repository<RoleMembership>;

let orgId: string;
let otherOrgId: string;
let userId: string;
let otherUserId: string;

let svc: NotificationService;
let events: { sendMessage: jest.Mock; emit: jest.Mock };
let hub: FakeFanoutHub;
let mailer: { send: jest.Mock; sendTemplate: jest.Mock };

function makeDto(overrides: Partial<BillingEventDTO> = {}): BillingEventDTO {
  return {
    organizationId: orgId,
    type: NotificationTypeENUM.CREDIT_THRESHOLD,
    title: 'Flux credits below 20%',
    body: 'Your organization has used 82% of its monthly Flux credit allotment.',
    recipientUserIds: [userId],
    ...overrides,
  };
}

interface ClaimRow {
  recipientKey: string;
  deliveryCount: number;
  claimedAt: Date;
}

async function claimRows(organizationId = orgId): Promise<ClaimRow[]> {
  return ds.query<ClaimRow[]>('SELECT "recipientKey", "deliveryCount", "claimedAt" FROM "billing_event_deliveries" WHERE "organizationId" = $1 ORDER BY "recipientKey"', [organizationId]);
}

/** Backdates every claim in the org so the staleness branch has genuinely elapsed (or genuinely has not). */
async function ageClaims(interval: string): Promise<void> {
  await ds.query('UPDATE "billing_event_deliveries" SET "claimedAt" = now() - $2::interval WHERE "organizationId" = $1', [orgId, interval]);
}

async function notificationCount(organizationId = orgId): Promise<number> {
  return notificationRepo.count({ where: { organizationId } });
}

/** A notification stamped with an EXACT createdAt — microseconds included, which only Postgres can hold. */
async function seedAt(exactCreatedAt: string, title: string): Promise<string> {
  const rows = await ds.query<Array<{ notificationId: string }>>(
    `INSERT INTO "notifications" ("organizationId","userId","type","title","body","data","createdAt")
     VALUES ($1,$2,$3,$4,'body','{}',$5::timestamptz) RETURNING "notificationId"`,
    [orgId, userId, NotificationTypeENUM.CREDIT_THRESHOLD, title, exactCreatedAt],
  );
  return rows[0].notificationId;
}

beforeAll(async () => {
  moduleRef = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'postgres',
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        username: process.env.DB_USER ?? 'postgres',
        password: process.env.DB_PASSWORD ?? 'postgres',
        database: process.env.DB_NAME ?? 'kineticflux_svc_test',
        entities: ENTITIES,
        synchronize: false,
        logging: false,
      }),
      TypeOrmModule.forFeature([Notification, Organization, User, Role, RoleMembership]),
    ],
  }).compile();

  ds = moduleRef.get(DataSource);
  // The dev/CI safety net, on the REAL DataSource: every statement this suite
  // issues — the service's, the scheduler's and its own fixtures' — is checked
  // against TENANT_SCOPED_TABLES, which now lists both notification tables.
  installMissingOrgFilterGuard(ds);

  notificationRepo = moduleRef.get(getRepositoryToken(Notification));
  orgRepo = moduleRef.get(getRepositoryToken(Organization));
  userRepo = moduleRef.get(getRepositoryToken(User));
  roleMembershipRepo = moduleRef.get(getRepositoryToken(RoleMembership));

  const suffix = randomUUID().slice(0, 8);
  orgId = (await orgRepo.save(orgRepo.create({ name: `roulette-notif-${suffix}`, slug: `roulette-notif-${suffix}` }))).organizationId;
  otherOrgId = (await orgRepo.save(orgRepo.create({ name: `roulette-notif-other-${suffix}`, slug: `roulette-notif-other-${suffix}` }))).organizationId;
  userId = (await userRepo.save(userRepo.create({ emailOrUserName: `roulette-notif-${suffix}@example.com`, name: 'Roulette Notif' }))).userId;
  otherUserId = (await userRepo.save(userRepo.create({ emailOrUserName: `roulette-notif-other-${suffix}@example.com`, name: 'Roulette Notif Other' }))).userId;

  // `filterToOrgMembers` (the defense-in-depth check every explicit
  // recipientUserIds call goes through) needs a real active membership row.
  // A fresh database has no roles: svc seeds them when it starts.
  const roleRepo = moduleRef.get<Repository<Role>>(getRepositoryToken(Role));
  const role = (await roleRepo.findOneBy({ roleENUM: RoleENUM.MEMBER })) ?? (await roleRepo.save(roleRepo.create({ name: 'Member', roleENUM: RoleENUM.MEMBER })));
  await roleMembershipRepo.save(roleMembershipRepo.create({ organizationId: orgId, userId, roleId: role.roleId, isActive: true }));
  await roleMembershipRepo.save(roleMembershipRepo.create({ organizationId: otherOrgId, userId: otherUserId, roleId: role.roleId, isActive: true }));
}, 180_000);

beforeEach(async () => {
  await ds.query('DELETE FROM "billing_event_deliveries" WHERE "organizationId" = $1', [orgId]);
  await ds.query('DELETE FROM "notifications" WHERE "organizationId" = $1', [orgId]);
  await ds.query('DELETE FROM "notifications" WHERE "organizationId" = $1', [otherOrgId]);

  events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockReturnValue(true) };
  hub = new FakeFanoutHub();
  mailer = { send: jest.fn().mockResolvedValue(undefined), sendTemplate: jest.fn().mockResolvedValue(undefined) };

  svc = new NotificationService(
    notificationRepo,
    notificationRepo, // the 'read' replica points at the same DB in this tier
    moduleRef.get(getRepositoryToken(RoleMembership)),
    moduleRef.get(getRepositoryToken(User)),
    events as unknown as KFEventEmitterV2,
    hub.bus(),
    mailer,
  );
});

afterAll(async () => {
  if (ds?.isInitialized) {
    for (const org of [orgId, otherOrgId]) {
      await ds.query('DELETE FROM "billing_event_deliveries" WHERE "organizationId" = $1', [org]).catch(() => undefined);
      await ds.query('DELETE FROM "notifications" WHERE "organizationId" = $1', [org]).catch(() => undefined);
      await ds.query('DELETE FROM "role_memberships" WHERE "organizationId" = $1', [org]).catch(() => undefined);
    }
    await ds.query('DELETE FROM "users" WHERE "userId" = ANY($1)', [[userId, otherUserId]]).catch(() => undefined);
    await ds.query('DELETE FROM "organizations" WHERE "organizationId" = ANY($1)', [[orgId, otherOrgId]]).catch(() => undefined);
  }
  await moduleRef?.close();
});

// ─── 1-3: the ON CONFLICT arbiter, executed by Postgres ─────────────────────

describe('billing-event claim SQL against real Postgres (roulette 1-3)', () => {
  it('a first delivery claims the pair and creates the row', async () => {
    const result = await svc.emitBillingEvent(makeDto());

    expect(result.created).toBe(1);
    expect(await notificationCount()).toBe(1);
    expect(await claimRows()).toEqual([expect.objectContaining({ recipientKey: userId, deliveryCount: 1 })]);
  });

  it('a byte-identical producer retry is SUPPRESSED — no second row, no second email, and the claim is not even refreshed', async () => {
    mailer.send.mockClear();
    const first = await svc.emitBillingEvent(makeDto({ emailRecipients: ['ops@example.com'] }));
    const retry = await svc.emitBillingEvent(makeDto({ emailRecipients: ['ops@example.com'] }));

    expect(first.created).toBe(1);
    expect(retry.created).toBe(0);
    expect(await notificationCount()).toBe(1);
    expect(mailer.send).toHaveBeenCalledTimes(1);
    // deliveryCount still 1: the DO UPDATE branch is gated on staleness, so a
    // live claim takes the DO-NOTHING path and returns zero rows. A mock that
    // merely "returns [] the second time" cannot tell those apart.
    expect((await claimRows()).map((r) => r.deliveryCount)).toEqual([1, 1]); // userId + email:ops@example.com
  });

  it('a claim aged PAST the dedupe window is refreshed and re-delivers', async () => {
    await svc.emitBillingEvent(makeDto());
    const claimedBefore = (await claimRows())[0].claimedAt;
    await ageClaims(`${BILLING_EVENT_DEDUPE_WINDOW_HOURS + 1} hours`);

    const later = await svc.emitBillingEvent(makeDto());

    expect(later.created).toBe(1);
    expect(await notificationCount()).toBe(2);
    const [claim] = await claimRows();
    expect(claim.deliveryCount).toBe(2);
    expect(claim.claimedAt.getTime()).toBeGreaterThan(claimedBefore.getTime());
  });

  it('a claim aged ALMOST to the window is still suppressed (negative control for the staleness predicate)', async () => {
    await svc.emitBillingEvent(makeDto());
    await ageClaims(`${BILLING_EVENT_DEDUPE_WINDOW_HOURS - 1} hours`);

    const stillDuplicate = await svc.emitBillingEvent(makeDto());

    // Without the WHERE clause every conflict would refresh, and a retry at any
    // age would re-notify — the exact bug the window exists to prevent.
    expect(stillDuplicate.created).toBe(0);
    expect(await notificationCount()).toBe(1);
    expect((await claimRows())[0].deliveryCount).toBe(1);
  });

  it('two CONCURRENT deliveries of the same event: the unique constraint arbitrates, exactly one is delivered', async () => {
    const [a, b] = await Promise.all([svc.emitBillingEvent(makeDto()), svc.emitBillingEvent(makeDto())]);

    // This is what makes the claim an arbiter rather than a check-then-act: the
    // loser blocks on the unique index, then evaluates DO UPDATE … WHERE against
    // the winner's just-committed row and finds it fresh.
    expect(a.created + b.created).toBe(1);
    expect(await notificationCount()).toBe(1);
    expect((await claimRows())[0].deliveryCount).toBe(1);
  });

  it('an explicit email address and a userId can never collide as claim keys', async () => {
    await svc.emitBillingEvent(makeDto({ emailRecipients: [`${userId}@example.com`] }));

    expect((await claimRows()).map((r) => r.recipientKey).sort()).toEqual([userId, `email:${userId}@example.com`].sort());
  });

  it('a DIFFERENT event to the same recipient is claimed separately', async () => {
    await svc.emitBillingEvent(makeDto());
    const other = await svc.emitBillingEvent(makeDto({ body: 'Your organization has used 95% of its monthly Flux credit allotment.' }));

    expect(other.created).toBe(1);
    expect(await claimRows()).toHaveLength(2);
  });

  it('the producer-supplied eventId is what identifies the event when present (roulette 1-8, end to end)', async () => {
    const eventId = randomUUID();
    await svc.emitBillingEvent(makeDto({ eventId }));
    // Different text, SAME id -> still one logical event, so still suppressed.
    const reworded = await svc.emitBillingEvent(makeDto({ eventId, title: 'Reworded by the producer' }));

    expect(reworded.created).toBe(0);
    expect(await claimRows()).toEqual([expect.objectContaining({ recipientKey: userId })]);
  });
});

// ─── 1-5: keyset pagination across microsecond-apart rows ───────────────────

describe('cursor pagination precision (roulette 1-5)', () => {
  // Three rows inside ONE millisecond — exactly what emitBillingEvent's
  // same-transaction fan-out produces, since every row takes the same now().
  const SAME_MS = '2026-07-09T12:00:00.123';
  const EXACT = [`${SAME_MS}789Z`, `${SAME_MS}456Z`, `${SAME_MS}123Z`];

  it('walks every same-millisecond row without skipping one', async () => {
    const ids = [];
    for (const [i, at] of EXACT.entries()) ids.push(await seedAt(at, `micro-${i}`));

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < EXACT.length; i++) {
      const page = await svc.listForUser(orgId, userId, { limit: 1, cursor });
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0].notificationId);
      cursor = page.nextCursor ?? undefined;
    }

    // Newest first, and all three present: pre-fix the cursor carried
    // ...123 (ms-truncated), so page 2 asked for rows strictly older than the
    // MILLISECOND and skipped the two later-in-the-same-ms neighbours.
    expect(seen).toEqual(ids);
    expect(cursor).toBeUndefined();
  });

  it('the cursor it issues carries the microseconds (a ms-truncated one skips — this is the defect, pinned)', async () => {
    const ids = [];
    for (const [i, at] of EXACT.entries()) ids.push(await seedAt(at, `micro-truncated-${i}`));

    const page1 = await svc.listForUser(orgId, userId, { limit: 1 });
    const issued = JSON.parse(Buffer.from(page1.nextCursor as string, 'base64url').toString('utf8')) as { createdAt: string };
    expect(issued.createdAt).toBe(EXACT[0]);

    // Re-issue the same cursor with the timestamp truncated to milliseconds —
    // byte-for-byte what the pre-fix encoder emitted — and the next page starts
    // BELOW the whole millisecond.
    const truncated = Buffer.from(JSON.stringify({ createdAt: `${SAME_MS}Z`, notificationId: ids[0] })).toString('base64url');
    const skipped = await svc.listForUser(orgId, userId, { limit: 10, cursor: truncated });
    expect(skipped.items.map((n) => n.notificationId)).not.toContain(ids[1]);
  });

  it('rejects a cursor whose createdAt is not a timestamp before it reaches the driver (roulette 1-1)', async () => {
    const bad = Buffer.from(JSON.stringify({ createdAt: 'garbage', notificationId: randomUUID() })).toString('base64url');

    // Pre-fix this built an Invalid Date, handed it to pg as a bound parameter
    // and surfaced as a 500. A 400 is the documented contract.
    await expect(svc.listForUser(orgId, userId, { cursor: bad })).rejects.toMatchObject({ status: 400 });
  });

  it('a cursor naming a uuid from ANOTHER org still only pages this org (the cursor is a boundary, never an ACL)', async () => {
    for (const [i, at] of EXACT.entries()) await seedAt(at, `micro-scope-${i}`);
    const foreign = Buffer.from(JSON.stringify({ createdAt: `${SAME_MS}999Z`, notificationId: randomUUID() })).toString('base64url');

    const page = await svc.listForUser(otherOrgId, userId, { limit: 10, cursor: foreign });

    expect(page.items).toEqual([]);
  });
});

// ─── 1-6/1-7: org-scoping under the real guard ──────────────────────────────

describe('org-scoped reads and writes under the missing-org-filter guard (roulette 1-6/1-7)', () => {
  it('markRead marks the row read — and its UPDATE satisfies the guard now that `notifications` is registered', async () => {
    const id = await seedAt('2026-07-09T12:00:00.500000Z', 'to-be-read');

    const dto = await svc.markRead(orgId, userId, id);

    expect(dto.readAt).not.toBeNull();
    expect((await notificationRepo.findOneOrFail({ where: { organizationId: orgId, notificationId: id } })).readAt).not.toBeNull();
  });

  it('the PK-only UPDATE markRead used to issue now THROWS under the guard', async () => {
    const id = await seedAt('2026-07-09T12:00:00.600000Z', 'pk-only');

    // The pre-fix write, verbatim. This is what "latent until the table is
    // registered" meant — and why 1-6 had to land before 1-7.
    await expect(ds.query('UPDATE "notifications" SET "readAt" = now() WHERE "notificationId" = $1', [id])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  it('a cross-org markRead 404s and leaves the row unread', async () => {
    const id = await seedAt('2026-07-09T12:00:00.700000Z', 'cross-org');

    await expect(svc.markRead(otherOrgId, userId, id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await notificationRepo.findOneOrFail({ where: { organizationId: orgId, notificationId: id } })).readAt).toBeNull();
  });

  it('a cross-USER markRead in the same org 404s and leaves the row unread', async () => {
    const id = await seedAt('2026-07-09T12:00:00.800000Z', 'cross-user');

    await expect(svc.markRead(orgId, otherUserId, id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await notificationRepo.findOneOrFail({ where: { organizationId: orgId, notificationId: id } })).readAt).toBeNull();
  });

  it('markAllRead and unreadCount stay inside (org, user)', async () => {
    await seedAt('2026-07-09T12:00:00.900000Z', 'unread-1');
    await seedAt('2026-07-09T12:00:00.910000Z', 'unread-2');

    expect(await svc.unreadCount(orgId, userId)).toBe(2);
    expect(await svc.markAllRead(otherOrgId, userId)).toEqual({ updated: 0 });
    expect(await svc.markAllRead(orgId, userId)).toEqual({ updated: 2 });
    expect(await svc.unreadCount(orgId, userId)).toBe(0);
  });
});

// ─── 1-4: the retention prune, against Postgres and the guard ───────────────

describe('BillingEventDeliveriesPruneScheduler against real Postgres (roulette 1-4)', () => {
  const lock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };

  function makeScheduler(retentionHours: number): BillingEventDeliveriesPruneScheduler {
    const previous = process.env['BILLING_EVENT_DELIVERIES_RETENTION_HOURS'];
    process.env['BILLING_EVENT_DELIVERIES_RETENTION_HOURS'] = String(retentionHours);
    const scheduler = new BillingEventDeliveriesPruneScheduler(ds, lock as unknown as RedisLeaderLockService);
    if (previous === undefined) delete process.env['BILLING_EVENT_DELIVERIES_RETENTION_HOURS'];
    else process.env['BILLING_EVENT_DELIVERIES_RETENTION_HOURS'] = previous;
    return scheduler;
  }

  it('deletes claims past retention, keeps the ones still inside it, and is not rejected by the org-filter guard', async () => {
    await svc.emitBillingEvent(makeDto());
    await ageClaims('30 hours');
    await svc.emitBillingEvent(makeDto({ body: 'a second, fresher event' }));
    expect(await claimRows()).toHaveLength(2);

    // 24h retention (the floor): the 30h-old claim goes, the fresh one stays.
    // The DELETE runs through the guard-wrapped DataSource, so its @cross-org
    // marker is load-bearing here rather than asserted against a regex.
    await makeScheduler(BILLING_EVENT_DEDUPE_WINDOW_HOURS).run();

    const remaining = await claimRows();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].claimedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('a pruned claim lets the same event be delivered again — which is why retention is floored at the dedupe window', async () => {
    await svc.emitBillingEvent(makeDto());
    await ageClaims('30 hours');
    await makeScheduler(BILLING_EVENT_DEDUPE_WINDOW_HOURS).run();

    const afterPrune = await svc.emitBillingEvent(makeDto());

    // Deliberate: past the window a repeat IS a new alert. The same mechanism
    // with a sub-window retention would re-notify inside the window instead,
    // which is what the clamp forbids.
    expect(afterPrune.created).toBe(1);
    expect((await claimRows())[0].deliveryCount).toBe(1);
  });
});
