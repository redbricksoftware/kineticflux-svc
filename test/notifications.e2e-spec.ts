import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, In } from 'typeorm';
import request from 'supertest';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import type { NotificationDTO, NotificationListDTO } from '@kineticflux/shared-dto/notification/notification.dto';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Notifications (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let userA: BootstrappedUser; // FLOW_READ in orgA
  let userA2: BootstrappedUser; // FLOW_READ in orgA, no notifications of their own
  let userB: BootstrappedUser; // FLOW_READ in orgB, no notifications
  let userNoPerm: BootstrappedUser; // orgA member with NO permissions — for the 403 check

  const createdNotificationIds: string[] = [];

  const listUrl = (orgId: string): string => `/organizations/${orgId}/notifications`;
  const unreadCountUrl = (orgId: string): string => `/organizations/${orgId}/notifications/unread-count`;
  const markReadUrl = (orgId: string, id: string): string => `/organizations/${orgId}/notifications/${id}/read`;
  const markAllReadUrl = (orgId: string): string => `/organizations/${orgId}/notifications/read-all`;

  async function seedNotification(overrides: Partial<Notification> = {}): Promise<Notification> {
    const repo = ds.getRepository(Notification);
    const row = await repo.save(
      repo.create({
        organizationId: orgA.org.organizationId,
        userId: userA.user.userId,
        type: NotificationTypeENUM.CREDIT_THRESHOLD,
        title: 'Flux credits below 20%',
        body: 'Your organization has used 82% of its monthly Flux credit allotment.',
        data: {},
        readAt: null,
        ...overrides,
      }),
    );
    createdNotificationIds.push(row.notificationId);
    return row;
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    userA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt);
    userA2 = await bootstrapTestUser(ds, orgA.org.organizationId, jwt);
    userB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt);
    userNoPerm = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, []);
  }, 60_000);

  afterAll(async () => {
    if (createdNotificationIds.length > 0) {
      // Org-scoped, not by bare id: `notifications` is a registered tenant table
      // (missing-org-filter.guard.ts), so a PK-only DELETE throws under the dev
      // guard. Both orgs appear because one row is deliberately seeded into orgB.
      await ds.getRepository(Notification).delete({ organizationId: In([orgA.org.organizationId, orgB.org.organizationId]), notificationId: In(createdNotificationIds) });
    }
    await deleteBootstrappedUser(ds, userA);
    await deleteBootstrappedUser(ds, userA2);
    await deleteBootstrappedUser(ds, userB);
    await deleteBootstrappedUser(ds, userNoPerm);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  describe('1. List + org isolation', () => {
    it('an empty org returns { items: [], nextCursor: null }', async () => {
      const res = await request(httpServer(app)).get(listUrl(orgB.org.organizationId)).set('Authorization', `Bearer ${userB.accessToken}`).expect(200);
      const body = jsonBody<NotificationListDTO>(res);
      expect(body.items).toEqual([]);
      expect(body.nextCursor).toBeNull();
    });

    it('lists notifications seeded for (orgA, userA)', async () => {
      await seedNotification({ title: 'first' });
      await seedNotification({ title: 'second' });

      const res = await request(httpServer(app)).get(listUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200);
      const body = jsonBody<NotificationListDTO>(res);
      expect(body.items.length).toBeGreaterThanOrEqual(2);
      expect(body.items.every((n) => n.organizationId === orgA.org.organizationId)).toBe(true);
      expect(body.items.every((n) => n.userId === userA.user.userId)).toBe(true);
    });

    it("org isolation: a row seeded for the SAME userId but a DIFFERENT organizationId is excluded from orgA's list", async () => {
      // userA is not a member of orgB, but the Notification FK only requires a
      // valid userId — insert directly to prove the query-level org boundary,
      // independent of RBAC membership.
      const crossOrgRow = await seedNotification({ organizationId: orgB.org.organizationId, title: 'belongs to orgB' });

      const res = await request(httpServer(app)).get(listUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200);
      const body = jsonBody<NotificationListDTO>(res);
      expect(body.items.some((n) => n.notificationId === crossOrgRow.notificationId)).toBe(false);
    });

    it("userId isolation: userA2 (same org, no notifications of their own) sees an EMPTY list despite userA's rows existing", async () => {
      const res = await request(httpServer(app)).get(listUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA2.accessToken}`).expect(200);
      const body = jsonBody<NotificationListDTO>(res);
      expect(body.items).toEqual([]);
    });

    it("userId isolation: userA2's unread-count is 0 while userA has unread notifications in the same org", async () => {
      const userACount = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      expect(userACount.count).toBeGreaterThan(0);

      const userA2Count = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA2.accessToken}`).expect(200));
      expect(userA2Count.count).toBe(0);
    });

    it('user with no FLOW_READ permission in orgA → 403', async () => {
      await request(httpServer(app)).get(listUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userNoPerm.accessToken}`).expect(403);
    });

    it('unauthenticated request → 401', async () => {
      await request(httpServer(app)).get(listUrl(orgA.org.organizationId)).expect(401);
    });
  });

  describe('2. unread-count + mark-read', () => {
    let unreadRow: Notification;

    it('unread-count reflects only readAt IS NULL rows', async () => {
      unreadRow = await seedNotification({ title: 'to be read' });

      const before = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      expect(before.count).toBeGreaterThan(0);
    });

    it('PATCH :id/read sets readAt and drops the unread count by one', async () => {
      const beforeCount = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200)).count;

      const res = await request(httpServer(app)).patch(markReadUrl(orgA.org.organizationId, unreadRow.notificationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200);
      const updated = jsonBody<NotificationDTO>(res);
      expect(updated.notificationId).toBe(unreadRow.notificationId);
      expect(updated.readAt).not.toBeNull();

      const afterCount = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200)).count;
      expect(afterCount).toBe(beforeCount - 1);
    });

    it('PATCH :id/read is idempotent — re-reading an already-read row still 200s with the same readAt', async () => {
      const res1 = jsonBody<NotificationDTO>(await request(httpServer(app)).patch(markReadUrl(orgA.org.organizationId, unreadRow.notificationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      const res2 = jsonBody<NotificationDTO>(await request(httpServer(app)).patch(markReadUrl(orgA.org.organizationId, unreadRow.notificationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      expect(res2.readAt).toBe(res1.readAt);
    });

    it('PATCH :id/read for a notification belonging to a different user in the SAME org → 404 (no existence leak)', async () => {
      const otherUsersRow = await seedNotification({ title: 'belongs to userA only' });
      await request(httpServer(app)).patch(markReadUrl(orgA.org.organizationId, otherUsersRow.notificationId)).set('Authorization', `Bearer ${userA2.accessToken}`).expect(404);
    });

    it('PATCH :id/read for a nonexistent id → 404', async () => {
      await request(httpServer(app)).patch(markReadUrl(orgA.org.organizationId, '00000000-0000-0000-0000-000000000000')).set('Authorization', `Bearer ${userA.accessToken}`).expect(404);
    });
  });

  describe('3. mark-all-read', () => {
    it('marks every unread row read and zeroes the unread count', async () => {
      await seedNotification({ title: 'unread-1' });
      await seedNotification({ title: 'unread-2' });

      const beforeCount = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200)).count;
      expect(beforeCount).toBeGreaterThan(0);

      const res = jsonBody<{ updated: number }>(await request(httpServer(app)).patch(markAllReadUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      expect(res.updated).toBe(beforeCount);

      const afterCount = jsonBody<{ count: number }>(await request(httpServer(app)).get(unreadCountUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200)).count;
      expect(afterCount).toBe(0);
    });

    it('a second call with nothing left to mark returns updated: 0', async () => {
      const res = jsonBody<{ updated: number }>(await request(httpServer(app)).patch(markAllReadUrl(orgA.org.organizationId)).set('Authorization', `Bearer ${userA.accessToken}`).expect(200));
      expect(res.updated).toBe(0);
    });
  });

  describe('4. Cursor pagination', () => {
    it('a limit smaller than the row count returns a usable nextCursor that advances the page', async () => {
      for (let i = 0; i < 3; i++) {
        await seedNotification({ title: `page-${i}` });
      }

      const page1 = jsonBody<NotificationListDTO>(
        await request(httpServer(app))
          .get(`${listUrl(orgA.org.organizationId)}?limit=2`)
          .set('Authorization', `Bearer ${userA.accessToken}`)
          .expect(200),
      );
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = jsonBody<NotificationListDTO>(
        await request(httpServer(app))
          .get(`${listUrl(orgA.org.organizationId)}?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`)
          .set('Authorization', `Bearer ${userA.accessToken}`)
          .expect(200),
      );
      const page1Ids = new Set(page1.items.map((n) => n.notificationId));
      expect(page2.items.some((n) => page1Ids.has(n.notificationId))).toBe(false);
    });

    it('a malformed cursor → 400', async () => {
      await request(httpServer(app))
        .get(`${listUrl(orgA.org.organizationId)}?cursor=not-a-real-cursor`)
        .set('Authorization', `Bearer ${userA.accessToken}`)
        .expect(400);
    });
  });
});
