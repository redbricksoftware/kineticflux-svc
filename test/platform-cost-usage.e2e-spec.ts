// svc/test/platform-cost-usage.e2e-spec.ts
/**
 * Platform Cost & Usage Rollup e2e — snapshot endpoint
 *
 * Auth pattern mirrors test/platform-connector-vendor-health.e2e-spec.ts:
 *  - bootstrapPlatformUser → JWT with organizationId: null + PLATFORM_ADMIN.
 *  - PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL).
 *  - seedMultiOrg provides org + flow + flowRun rows needed for vertex result FKs.
 *
 * Per memory feedback_e2e-flowrun-direct-insert: use repository inserts directly
 * (no BullMQ workers, no fireWebhook helpers).
 *
 * Per memory feedback_jest-db-name-import-time: DB_NAME and DB_READ_NAME must be set
 * to kineticflux_svc_test before this module resolves (done via the npm script, not beforeAll).
 *
 * Per memory feedback_e2e-npm-script-needs-db-read-name: BOTH DB_NAME and DB_READ_NAME
 * are set on the npm script to prevent the read replica from hitting the dev DB.
 *
 * TokenSvcClientService is overridden at the test-module level so we test composition,
 * not the cross-service HTTP boundary.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';
import {
  FlowRunVertexResult,
  Organization,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
  User,
  VertexResultStatusENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { TokenSvcClientService } from '../src/token-svc/services/token-svc-client.service.js';
import {
  bootstrapPlatformUser,
  bootstrapTestUser,
  deleteBootstrappedUser,
  type BootstrappedUser,
} from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';

describe('GET /platform/cost-usage (e2e)', () => {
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

  // OrgC is a deleted org — exists only in token-svc mock response, not in the DB.
  const orgCDeleted = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

  // Mock the upstream so we test composition, not the cross-service HTTP boundary.
  const mockedTokenSvc = {
    adminGetCrossOrgCostSummary: jest.fn(),
  };

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TokenSvcClientService)
      .useValue(mockedTokenSvc as any)
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    vrRepo = module.get<Repository<FlowRunVertexResult>>(
      getRepositoryToken(FlowRunVertexResult),
    );

    seeded = await seedMultiOrg(ds, jwt);

    // PlatformAdminGuard requires a real DB-level RoleMembership with
    // organizationId IS NULL. bootstrapPlatformUser only mints a JWT — we
    // also need the membership row for the guard's findOne to succeed.
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
    const platformRole = await ds
      .getRepository(Role)
      .findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        organizationId: null,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    // Use orgA = seeded.orgs[0] and orgB = seeded.orgs[1] as the two
    // organizations that have vertex results in the DB.
    const orgAId = seeded.orgs[0].organizationId;
    const orgBId = seeded.orgs[1].organizationId;
    const runAId = seeded.failedRunsByOrg[orgAId];
    const runBId = seeded.failedRunsByOrg[orgBId];

    // -----------------------------------------------------------------------
    // Seed runner-compute vertex_results.
    // eventSeq is bigint serialized as string (per entity definition).
    // -----------------------------------------------------------------------

    const now = Date.now();
    const hAgo = (h: number) => new Date(now - h * 60 * 60 * 1000);
    const dAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000);

    let seq = 1;
    const baseRow = (overrides: Partial<FlowRunVertexResult>): Partial<FlowRunVertexResult> => ({
      vertexId: 'v-' + Math.random().toString(36).slice(2),
      componentId: 'placeholder.action',
      status: VertexResultStatusENUM.BUILT,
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
      inputTokens: '0' as unknown as string,
      outputTokens: '0' as unknown as string,
      cacheCreationTokens: '0' as unknown as string,
      cacheReadTokens: '0' as unknown as string,
      costMicros: '0' as unknown as string,
      usageEventId: null,
      modelSlug: null,
      providerSlug: null,
      usageOccurredAt: null,
      appliedEventSeqs: [] as unknown as string[],
      eventSeq: String(seq++) as unknown as string,
      updatedAt: null,
      ...overrides,
    });

    const rows: Partial<FlowRunVertexResult>[] = [
      // OrgA: 5000ms at -1h → included in 24h window
      baseRow({ organizationId: orgAId, flowRunId: runAId, durationMs: 5000, createdAt: hAgo(1) }),
      // OrgA: 3000ms at -2h → included in 24h window
      baseRow({ organizationId: orgAId, flowRunId: runAId, durationMs: 3000, createdAt: hAgo(2) }),
      // OrgA: 7000ms at -3d → included in 7d window, excluded from 24h
      baseRow({ organizationId: orgAId, flowRunId: runAId, durationMs: 7000, createdAt: dAgo(3) }),
      // OrgA: 1000ms at -8d → excluded from 7d window entirely
      baseRow({ organizationId: orgAId, flowRunId: runAId, durationMs: 1000, createdAt: dAgo(8) }),
      // OrgB: 12000ms at -1h → included in 24h window
      baseRow({ organizationId: orgBId, flowRunId: runBId, durationMs: 12000, createdAt: hAgo(1) }),
      // OrgB: null durationMs at -1h → excluded (durationMs IS NOT NULL filter)
      baseRow({ organizationId: orgBId, flowRunId: runBId, durationMs: null, createdAt: hAgo(1) }),
    ];

    const saved = await vrRepo.save(rows as FlowRunVertexResult[]);
    for (const row of saved) vrIds.push(row.flowRunVertexResultId);

    // Mock the token-svc response. Includes orgCDeleted which does NOT exist
    // in the svc Organization table — verifies that organizationName surfaces
    // as null for deleted orgs.
    mockedTokenSvc.adminGetCrossOrgCostSummary.mockResolvedValue({
      rows: [
        {
          orgId: orgAId,
          spend24hCents: '100',
          spend7dCents: '500',
          eventCount24h: '2',
          eventCount7d: '5',
          lastEventAt: hAgo(1).toISOString(),
        },
        {
          orgId: orgBId,
          spend24hCents: '50',
          spend7dCents: '50',
          eventCount24h: '1',
          eventCount7d: '1',
          lastEventAt: hAgo(1).toISOString(),
        },
        {
          orgId: orgCDeleted,
          spend24hCents: '0',
          spend7dCents: '25',
          eventCount24h: '0',
          eventCount7d: '1',
          lastEventAt: dAgo(3).toISOString(),
        },
      ],
      asOf: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    // Delete seeded vertex results first (FK child of flow_runs).
    for (const id of vrIds) {
      await ds.getRepository(FlowRunVertexResult).delete({ flowRunVertexResultId: id });
    }
    // Delete the platform membership (organizationId IS NULL — not caught by
    // seedMultiOrg's org-scoped cleanup).
    if (platformMembership?.roleMembershipId) {
      await ds
        .getRepository(RoleMembership)
        .delete({ roleMembershipId: platformMembership.roleMembershipId });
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

  it('returns the snapshot for a platform admin', async () => {
    const orgAId = seeded.orgs[0].organizationId;

    const res = await request(app.getHttpServer())
      .get('/platform/cost-usage')
      .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
      .expect(200);

    // ---- KPI ----------------------------------------------------------------
    // totalSpend24hCents = 100 (orgA) + 50 (orgB) + 0 (orgCDeleted) = 150
    expect(res.body.kpi.totalSpend24hCents).toBe('150');
    // totalComputeMs24h = 5000 (orgA -1h) + 3000 (orgA -2h) + 12000 (orgB -1h) = 20000
    expect(res.body.kpi.totalComputeMs24h).toBe('20000');
    // activeOrgs24h: orgA (spend=100) + orgB (spend=50) → 2 orgs with spend24h > 0
    expect(res.body.kpi.activeOrgs24h).toBe(2);

    // ---- Per-org rows -------------------------------------------------------
    expect(res.body.orgs).toHaveLength(3);

    // OrgA should have the correct compute figures
    const orgARow = res.body.orgs.find((r: any) => r.organizationId === orgAId);
    expect(orgARow).toBeDefined();
    expect(orgARow.organizationName).toBe(seeded.orgs[0].name);
    // computeMs24h = 5000 + 3000 = 8000
    expect(orgARow.computeMs24h).toBe('8000');
    // computeMs7d = 5000 + 3000 + 7000 = 15000
    expect(orgARow.computeMs7d).toBe('15000');

    // OrgC is a deleted org — its name should be null
    const deleted = res.body.orgs.find((r: any) => r.organizationId === orgCDeleted);
    expect(deleted).toBeDefined();
    expect(deleted.organizationName).toBeNull();
    expect(deleted.computeMs24h).toBe('0');

    // ---- Top spenders -------------------------------------------------------
    expect(res.body.topSpenders).toHaveLength(3);

    // ---- Envelope -----------------------------------------------------------
    expect(typeof res.body.snapshotAt).toBe('string');
  });

  it('returns 403 for a non-platform-admin user', async () => {
    const orgId = seeded.orgs[0].organizationId;
    const orgUser = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ]);

    await request(app.getHttpServer())
      .get('/platform/cost-usage')
      .set('Authorization', `Bearer ${orgUser.accessToken}`)
      .expect(403);

    await deleteBootstrappedUser(ds, orgUser);
  });
});
