// svc/test/platform-connector-vendor-health.e2e-spec.ts
/**
 * Platform Connector Vendor Health e2e — snapshot endpoint
 *
 * Auth pattern mirrors test/platform-webhook-deliverability.e2e-spec.ts:
 *  - bootstrapPlatformUser → JWT with organizationId: null + PLATFORM_ADMIN.
 *  - PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL).
 *  - seedMultiOrg provides org + flow + flowRun rows needed for vertex result FKs.
 *
 * Per memory feedback_e2e-flowrun-direct-insert: use repository inserts directly
 * (no BullMQ workers, no fireWebhook helpers).
 *
 * Per memory feedback_jest-db-name-import-time: DB_NAME must be set to svc_test
 * before this module resolves (done via the npm script, not beforeAll).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';
import { FlowRunVertexResult, PermissionENUM, Role, RoleENUM, RoleMembership, User, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { ConnectorVendorHealthSnapshotDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('GET /platform/connector-vendor-health (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let vrRepo: Repository<FlowRunVertexResult>;

  let seeded: SeededMultiOrg;
  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;

  // Track inserted vertex result row IDs for targeted cleanup in afterAll.
  const vrIds: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    vrRepo = module.get<Repository<FlowRunVertexResult>>(getRepositoryToken(FlowRunVertexResult));

    seeded = await seedMultiOrg(ds, jwt);

    // PlatformAdminGuard requires a real DB-level RoleMembership with
    // organizationId IS NULL. bootstrapPlatformUser creates the JWT but no
    // membership row — we must insert the row here.
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    // -----------------------------------------------------------------------
    // Seed vertex result rows
    // -----------------------------------------------------------------------

    const orgId = seeded.orgs[0].organizationId;
    const flowRunId = seeded.failedRunsByOrg[orgId];

    const now = Date.now();
    const hAgo = (h: number) => new Date(now - h * 60 * 60 * 1000);
    const dAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000);

    let seq = 1;
    const baseRow = (overrides: Partial<FlowRunVertexResult>): Partial<FlowRunVertexResult> => ({
      organizationId: orgId,
      flowRunId,
      vertexId: `v-${Math.random().toString(36).slice(2)}`,
      componentId: 'placeholder.action',
      loopVertexId: null,
      iterationIndex: null,
      iterationTotal: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      inputSummary: null,
      outputSummary: null,
      inputPayload: null,
      outputPayload: null,
      payloadPurgedAt: null,
      error: null,
      skipReason: null,
      reusedFromRunId: null,
      inputTokens: '0',
      outputTokens: '0',
      cacheCreationTokens: '0',
      cacheReadTokens: '0',
      costMicros: '0',
      usageEventId: null,
      modelSlug: null,
      providerSlug: null,
      usageOccurredAt: null,
      appliedEventSeqs: [],
      eventSeq: String(seq++),
      updatedAt: null,
      ...overrides,
    });

    const rows: Partial<FlowRunVertexResult>[] = [
      // 8 slack BUILT (-1h) → in 24h window
      ...Array.from({ length: 8 }, () =>
        baseRow({
          vendor: 'slack',
          componentId: 'slack.postMessage',
          status: VertexResultStatusENUM.BUILT,
          createdAt: hAgo(1),
        }),
      ),
      // 3 slack FAILED RATE_LIMIT (-2h) → in 24h window
      ...Array.from({ length: 3 }, () =>
        baseRow({
          vendor: 'slack',
          componentId: 'slack.postMessage',
          status: VertexResultStatusENUM.FAILED,
          error: {
            errorType: 'ComponentExecutionError',
            code: 'RATE_LIMIT',
            message: 'too many requests',
            retryable: false,
            userMessage: null,
          },
          createdAt: hAgo(2),
        }),
      ),
      // 1 slack FAILED_HANDLED RATE_LIMIT (-3h) → in 24h window
      baseRow({
        vendor: 'slack',
        componentId: 'slack.postMessage',
        status: VertexResultStatusENUM.FAILED_HANDLED,
        error: {
          errorType: 'ComponentExecutionError',
          code: 'RATE_LIMIT',
          message: 'too many requests',
          retryable: false,
          userMessage: null,
        },
        createdAt: hAgo(3),
      }),
      // 5 stripe BUILT (-1h) → in 24h window
      ...Array.from({ length: 5 }, () =>
        baseRow({
          vendor: 'stripe',
          componentId: 'stripe.charges.create',
          status: VertexResultStatusENUM.BUILT,
          createdAt: hAgo(1),
        }),
      ),
      // 1 stripe FAILED CARD_DECLINED (-4h) → in 24h window
      baseRow({
        vendor: 'stripe',
        componentId: 'stripe.charges.create',
        status: VertexResultStatusENUM.FAILED,
        error: {
          errorType: 'ComponentExecutionError',
          code: 'CARD_DECLINED',
          message: 'card declined',
          retryable: false,
          userMessage: null,
        },
        createdAt: hAgo(4),
      }),
      // 1 stripe TIMED_OUT (no code → errorType key used) (-5h) → in 24h window
      baseRow({
        vendor: 'stripe',
        componentId: 'stripe.charges.create',
        status: VertexResultStatusENUM.TIMED_OUT,
        error: {
          errorType: 'TimeoutError',
          code: null,
          message: 'operation timed out',
          retryable: true,
          userMessage: null,
        },
        createdAt: hAgo(5),
      }),
      // 1 slack BUILT (-25h) → excluded from 24h vendor breakdown window
      baseRow({
        vendor: 'slack',
        componentId: 'slack.postMessage',
        status: VertexResultStatusENUM.BUILT,
        createdAt: hAgo(25),
      }),
      // 1 null-vendor FAILED → excluded because vendor IS NOT NULL filter
      baseRow({
        vendor: null,
        componentId: 'transform.json',
        status: VertexResultStatusENUM.FAILED,
        error: {
          errorType: 'ComponentExecutionError',
          code: 'INVALID',
          message: 'invalid input',
          retryable: false,
          userMessage: null,
        },
        createdAt: hAgo(1),
      }),
      // Steps of our own, which call no vendor (svc-080-01). As the newest failures and
      // the most frequent steps they would come first in both lists.
      ...['core', 'kineticflux'].flatMap((vendor) =>
        Array.from({ length: 40 }, () =>
          baseRow({
            vendor,
            componentId: `${vendor}.step`,
            status: VertexResultStatusENUM.FAILED,
            error: { errorType: 'ComponentExecutionError', code: 'INVALID', message: 'invalid input', retryable: false, userMessage: null },
            createdAt: hAgo(0.1),
          }),
        ),
      ),
      // 1 slack FAILED RATE_LIMIT (-6d) → excluded from 24h breakdown, included in 7d failures
      baseRow({
        vendor: 'slack',
        componentId: 'slack.postMessage',
        status: VertexResultStatusENUM.FAILED,
        error: {
          errorType: 'ComponentExecutionError',
          code: 'RATE_LIMIT',
          message: 'too many requests',
          retryable: false,
          userMessage: null,
        },
        createdAt: dAgo(6),
      }),
    ];

    // Insert via the default (write) repo. vrRepo is injected from the default
    // DataSource, which TypeORM wires to the writer.
    const saved = await vrRepo.save(rows as FlowRunVertexResult[]);
    for (const row of saved) vrIds.push(row.flowRunVertexResultId);
  });

  afterAll(async () => {
    // Delete seeded vertex results first (FK child of flow_runs).
    for (const id of vrIds) {
      await ds.getRepository(FlowRunVertexResult).delete({ flowRunVertexResultId: id });
    }
    // Delete the platform membership (organizationId IS NULL — not caught by
    // seedMultiOrg's org-scoped cleanup).
    if (platformMembership?.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    if (platformAdmin?.user?.userId) {
      await ds.getRepository(User).delete({ userId: platformAdmin.user.userId });
    }
    await seeded.cleanup();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  it('returns 401 with no Authorization header', async () => {
    await request(httpServer(app)).get('/platform/connector-vendor-health').expect(401);
  });

  it('returns the snapshot for a platform admin', async () => {
    const res = await request(httpServer(app)).get('/platform/connector-vendor-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    const body = jsonBody<ConnectorVendorHealthSnapshotDTO>(res);

    // ---- KPI ----------------------------------------------------------------
    // 24h window rows: 8 slack BUILT + 3 slack FAILED + 1 slack FAILED_HANDLED
    //                + 5 stripe BUILT + 1 stripe FAILED + 1 stripe TIMED_OUT = 19
    // Errors: 3 FAILED + 1 FAILED_HANDLED + 1 FAILED + 1 TIMED_OUT = 6
    expect(body.kpi.totalCalls).toBeGreaterThanOrEqual(19);
    expect(body.kpi.totalErrors).toBeGreaterThanOrEqual(6);
    expect(body.kpi.errorRate).toBeGreaterThan(0);

    // ---- Vendor breakdown (24h) --------------------------------------------
    const slack = body.vendors.find((v) => v.vendor === 'slack');
    expect(slack).toBeDefined();
    expect(slack?.total).toBeGreaterThanOrEqual(12); // 8 + 3 + 1
    expect(slack?.succeeded).toBeGreaterThanOrEqual(8);
    expect(slack?.failed).toBeGreaterThanOrEqual(3);
    expect(slack?.failedHandled).toBeGreaterThanOrEqual(1);
    expect(slack?.timedOut).toBe(0);
    expect(slack?.topErrorCode).toBe('RATE_LIMIT');

    const stripe = body.vendors.find((v) => v.vendor === 'stripe');
    expect(stripe).toBeDefined();
    expect(stripe?.total).toBeGreaterThanOrEqual(7); // 5 + 1 + 1
    expect(stripe?.succeeded).toBeGreaterThanOrEqual(5);
    expect(stripe?.failed).toBeGreaterThanOrEqual(1);
    expect(stripe?.timedOut).toBeGreaterThanOrEqual(1);
    // CARD_DECLINED appears once, TimeoutError appears once — topErrorReason
    // returns the alphabetically-earlier key on a tie.
    expect(stripe?.topErrorCode).toBe('CARD_DECLINED');

    // slack has higher total than stripe → appears first
    expect(body.vendors[0].vendor).toBe('slack');

    // ---- Recent failures (7d) ----------------------------------------------
    // 3 slack FAILED (-2h) + 1 slack FAILED_HANDLED (-3h) +
    // 1 stripe FAILED (-4h) + 1 stripe TIMED_OUT (-5h) +
    // 1 slack FAILED (-6d) = 7 rows
    expect(body.recentFailures.length).toBeGreaterThanOrEqual(7);
    expect([...body.vendors, ...body.recentFailures].filter((r) => ['core', 'kineticflux'].includes(r.vendor))).toEqual([]);
    // Most recent rows come first; the -2h slack rows should be at the top
    expect(body.recentFailures[0].status).toBe(VertexResultStatusENUM.FAILED);
    // Every row must have a vendor (null-vendor row is excluded)
    expect(body.recentFailures.every((r) => r.vendor !== null)).toBe(true);

    // ---- Envelope ----------------------------------------------------------
    expect(typeof body.snapshotAt).toBe('string');
  });

  it('returns 403 for a non-platform-admin user', async () => {
    const orgId = seeded.orgs[0].organizationId;
    const orgUser = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ]);

    await request(httpServer(app)).get('/platform/connector-vendor-health').set('Authorization', `Bearer ${orgUser.accessToken}`).expect(403);

    await deleteBootstrappedUser(ds, orgUser);
  });
});
