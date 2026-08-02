// svc/test/platform-webhook-deliverability.e2e-spec.ts
/**
 * Platform Webhook Deliverability e2e — snapshot endpoint
 *
 * Auth pattern mirrors test/platform-queue-health.e2e-spec.ts:
 *  - bootstrapPlatformUser → JWT with organizationId: null + PLATFORM_ADMIN.
 *  - PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL).
 *  - seedMultiOrg provides org + flow rows needed for delivery row FKs.
 *
 * Per memory feedback_e2e-flowrun-direct-insert: use repository inserts
 * directly (no fireWebhook helpers, no BullMQ workers).
 *
 * Per memory feedback_jest-db-name-import-time: DB_NAME must be set to
 * svc_test before this module resolves (done via the npm script).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User, WebhookDelivery, WebhookDeliveryResultENUM, WebhookDirectionENUM } from '@kineticflux/shared-dto';
import type { WebhookDeliverabilitySnapshotDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('GET /platform/webhook-deliverability (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let wdRepo: Repository<WebhookDelivery>;

  let seeded: SeededMultiOrg;
  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;

  // Track inserted delivery rows so afterAll can clean them
  const deliveryIds: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    wdRepo = module.get<Repository<WebhookDelivery>>(getRepositoryToken(WebhookDelivery));

    seeded = await seedMultiOrg(ds, jwt);
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    const orgId = seeded.orgs[0].organizationId;
    const flowId = seeded.flowsByOrg[orgId][0];
    const now = Date.now();
    const hAgo = (h: number) => new Date(now - h * 60 * 60 * 1000);
    const dAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000);

    const inboundRows: Partial<WebhookDelivery>[] = [
      ...Array.from({ length: 6 }, () => ({
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.ACCEPTED,
        status: 202,
        receivedAt: hAgo(1),
        userAgent: 'Stripe/1.0',
        direction: WebhookDirectionENUM.INBOUND,
      })),
      ...Array.from({ length: 2 }, () => ({
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.SIGNATURE_INVALID,
        status: 401,
        receivedAt: hAgo(2),
        userAgent: 'Stripe/1.0',
        direction: WebhookDirectionENUM.INBOUND,
      })),
      {
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.NOT_FOUND,
        status: 404,
        receivedAt: hAgo(3),
        // SVC-BUG-231: the real Slack Events API delivery UA. The old fixture
        // used a fabricated 'Slack-Webhook/1.0' that only ever matched the
        // (equally fabricated) 'slack-' prefix in VENDOR_MAP.
        userAgent: 'Slackbot 1.0 (+https://api.slack.com/robots)',
        direction: WebhookDirectionENUM.INBOUND,
      },
      // 25h ago — excluded by 24h window
      {
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.ACCEPTED,
        status: 202,
        receivedAt: hAgo(25),
        userAgent: 'Stripe/1.0',
        direction: WebhookDirectionENUM.INBOUND,
      },
    ];

    const outboundRows: Partial<WebhookDelivery>[] = [
      ...Array.from({ length: 2 }, () => ({
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.ERROR,
        status: 500,
        receivedAt: hAgo(2),
        direction: WebhookDirectionENUM.OUTBOUND,
        errorMessage: 'customer 500',
      })),
      // 8d ago — excluded by 7d window
      {
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.ERROR,
        status: 502,
        receivedAt: dAgo(8),
        direction: WebhookDirectionENUM.OUTBOUND,
        errorMessage: 'old',
      },
      // ACCEPTED outbound — excluded by `result != ACCEPTED`
      {
        organizationId: orgId,
        flowId,
        result: WebhookDeliveryResultENUM.ACCEPTED,
        status: 202,
        receivedAt: hAgo(1),
        direction: WebhookDirectionENUM.OUTBOUND,
      },
    ];

    const saved = await wdRepo.save([...inboundRows, ...outboundRows] as WebhookDelivery[]);
    for (const row of saved) deliveryIds.push(row.webhookDeliveryId);
  });

  afterAll(async () => {
    for (const id of deliveryIds) {
      await ds.getRepository(WebhookDelivery).delete({ webhookDeliveryId: id });
    }
    if (platformMembership?.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    if (platformAdmin?.user?.userId) {
      await ds.getRepository(User).delete({ userId: platformAdmin.user.userId });
    }
    await seeded.cleanup();
    await app.close();
  });

  it('returns 401 with no Authorization header', async () => {
    await request(httpServer(app)).get('/platform/webhook-deliverability').expect(401);
  });

  it('returns the snapshot for a platform admin', async () => {
    const res = await request(httpServer(app)).get('/platform/webhook-deliverability').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    const body = jsonBody<WebhookDeliverabilitySnapshotDTO>(res);

    expect(body.inboundKpi.total).toBeGreaterThanOrEqual(9);
    expect(body.inboundKpi.accepted).toBeGreaterThanOrEqual(6);
    expect(body.inboundKpi.rejected).toBeGreaterThanOrEqual(3);

    expect(body.inboundHourly).toHaveLength(24);

    const stripeRow = body.vendors.find((v) => v.vendor === 'Stripe');
    expect(stripeRow).toBeDefined();
    expect(stripeRow?.total).toBeGreaterThanOrEqual(8);
    expect(stripeRow?.accepted).toBeGreaterThanOrEqual(6);
    expect(stripeRow?.rejected).toBeGreaterThanOrEqual(2);
    expect(stripeRow?.topRejectReason).toBe('SIGNATURE_INVALID');

    const slackRow = body.vendors.find((v) => v.vendor === 'Slack');
    expect(slackRow).toBeDefined();
    expect(slackRow?.topRejectReason).toBe('NOT_FOUND');

    expect(body.outboundDlq.length).toBeGreaterThanOrEqual(2);
    for (const row of body.outboundDlq) {
      expect(row.result).not.toBe('ACCEPTED');
    }
    // 8d-old row should NOT appear
    const has8DayOld = body.outboundDlq.some((r) => r.errorMessage === 'old');
    expect(has8DayOld).toBe(false);

    expect(typeof body.snapshotAt).toBe('string');
  });

  it('returns 403 for a non-platform-admin user', async () => {
    const orgId = seeded.orgs[0].organizationId;
    const orgUser = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ]);

    await request(httpServer(app)).get('/platform/webhook-deliverability').set('Authorization', `Bearer ${orgUser.accessToken}`).expect(403);

    await deleteBootstrappedUser(ds, orgUser);
  });
});
