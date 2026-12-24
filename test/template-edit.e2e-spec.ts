/**
 * template-edit.e2e-spec.ts
 *
 * Covers Phase 2 (B3/B4) of the Edit Template Flow Editor plan:
 *
 * 1. PUT /templates/:id inline-graph round-trip — 200 + lockVersion bumps + reload returns updated nodes.
 * 2. Stale lockVersion — 409 with code TEMPLATE_STALE.
 * 3. Body with both graph and sourceFlowId — 400 with code BOTH_GRAPH_AND_SOURCE.
 * 4. Body with neither — 400 with code NEITHER_GRAPH_NOR_SOURCE.
 * 5. POST /organizations/:orgId/flows/test-run — 201, ephemeral flow exists with isEphemeralTestRun = true.
 *    Then simulate run.completed terminal event → ephemeral flow gone.
 * 6. DELETE /organizations/:orgId/flows/:flowId/ephemeral on a non-ephemeral flow — 404.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import request from 'supertest';
import { Flow, FlowRun, FlowVersion, Permission, PermissionENUM, Role, RoleENUM, RoleMembership, RolePermission, RunStatusENUM, Template, TemplateScopeENUM, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { TemplateTestRunService } from '../src/templates/services/templateTestRun.service.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { jsonBody, httpServer } from './helpers/http.js';

// ─── Response body shapes returned by the template-edit endpoints ────────────
interface TemplateEditBody {
  templateId: string;
  name: string;
  lockVersion: number;
  nodes: { id: string }[];
}
interface TestRunBody {
  runId: string;
  ephemeralFlowId: string;
}

// ─── Platform-admin bootstrapper (TEMPLATE_EDIT + FLOW_EXECUTE) ────────────────

interface PlatformAdminUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
}

async function bootstrapPlatformAdminWithFlowExecute(ds: DataSource, jwt: JwtService, orgId: string): Promise<PlatformAdminUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-tmpl-edit-${stamp}@e2e.test`,
      name: `e2e-tmpl-edit-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  const platformAdminRole = await roleRepo.findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId: undefined,
      roleId: platformAdminRole.roleId,
      isActive: true,
    }),
  );

  const allPerms = await permRepo.find();
  const permByEnum = new Map(allPerms.map((p) => [p.permissionENUM, p]));
  const grantedRolePerms = await rolePermRepo.find({
    where: { role: { roleId: platformAdminRole.roleId } },
    relations: {
      permission: true,
    },
  });
  const grantedPermIds = new Set(grantedRolePerms.map((rp) => rp.permission?.permissionId).filter((id): id is string => !!id));

  // Platform permissions (null org)
  const platformPerms = [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.TEMPLATE_EDIT, PermissionENUM.TEMPLATE_CREATE_PLATFORM, PermissionENUM.TEMPLATE_CREATE_ORG, PermissionENUM.TEMPLATE_DELETE].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  // Org-scoped permissions needed for POST /organizations/:orgId/flows/test-run
  // FLOW_EXECUTE is an org-scoped permission — it lives on the org entry in userPermissions
  const orgPerms = [PermissionENUM.FLOW_EXECUTE].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined; // allow even if not in PLATFORM_ADMIN role — we inject it directly
  });

  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [
        { organizationId: null, permissions: platformPerms },
        { organizationId: orgId, permissions: [PermissionENUM.TEMPLATE_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE, ...orgPerms] },
      ],
    },
    {
      secret: process.env.JWT_ACCESS_SECRET ?? 'e2e-access-secret-with-enough-entropy-for-prod-check',
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

async function deletePlatformAdminUser(ds: DataSource, u: PlatformAdminUser): Promise<void> {
  await ds.getRepository(RoleMembership).delete({ roleMembershipId: u.roleMembershipId });
  await ds.getRepository(User).delete({ userId: u.user.userId });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function cleanupEphemeralFlows(ds: DataSource, orgId: string): Promise<void> {
  const flowRepo = ds.getRepository(Flow);
  const flows = await flowRepo.find({ where: { organizationId: orgId, isEphemeralTestRun: true } });
  for (const flow of flows) {
    await ds.getRepository(FlowRun).delete({ flowId: flow.flowId });
    await ds.getRepository(FlowVersion).delete({ flowId: flow.flowId });
    await flowRepo.delete({ flowId: flow.flowId });
  }
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe('Template Edit (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let emitter: EventEmitter2;
  let testRunService: TemplateTestRunService;
  let runsEnqueueService: RunsEnqueueService;

  let orgA: SeededFixture;

  let platformAdmin: PlatformAdminUser;
  let memberA: BootstrappedUser;

  const createdTemplateIds: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    emitter = module.get(EventEmitter2);
    testRunService = module.get(TemplateTestRunService);
    runsEnqueueService = module.get(RunsEnqueueService);

    orgA = await seedOrgAndFlow(ds);
    platformAdmin = await bootstrapPlatformAdminWithFlowExecute(ds, jwt, orgA.org.organizationId);

    // memberA — no TEMPLATE_EDIT, no FLOW_EXECUTE
    memberA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [], RoleENUM.MEMBER);
  }, 90_000);

  afterAll(async () => {
    await cleanupEphemeralFlows(ds, orgA.org.organizationId);
    await Promise.all(
      createdTemplateIds.map((id) =>
        ds
          .getRepository(Template)
          .delete({ templateId: id })
          .catch(() => null),
      ),
    );
    await deletePlatformAdminUser(ds, platformAdmin);
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await app.close();
  });

  afterEach(() => {
    emitter.removeAllListeners();
    jest.clearAllMocks();
  });

  // ─── 1. PUT inline-graph round-trip ────────────────────────────────────────

  describe('PUT /templates/:id — inline-graph round-trip', () => {
    it('200 + lockVersion bumps + reload returns updated nodes', async () => {
      // Create a PLATFORM template first
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `inline-edit-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);

      const createBody = jsonBody<TemplateEditBody>(createRes);
      const templateId: string = createBody.templateId;
      const lockVersion0: number = createBody.lockVersion;
      createdTemplateIds.push(templateId);

      const updatedNodes = [{ id: 'n-inline-1', type: 'echo', position: { x: 10, y: 10 }, data: { foo: 'bar' } }];

      // PUT with graph payload (inline edit)
      const putRes = await request(httpServer(app))
        .put(`/templates/${templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          lockVersion: lockVersion0,
          graph: {
            nodes: updatedNodes,
            edges: [],
          },
        })
        .expect(200);

      const lockVersion1: number = jsonBody<TemplateEditBody>(putRes).lockVersion;
      expect(lockVersion1).toBeGreaterThan(lockVersion0);

      // Reload and confirm nodes were persisted
      const getRes = await request(httpServer(app)).get(`/templates/${templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      expect(jsonBody<TemplateEditBody>(getRes).nodes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'n-inline-1' })]));
    });
  });

  // ─── 2. Stale lockVersion → 409 TEMPLATE_STALE ────────────────────────────

  describe('PUT /templates/:id — stale lockVersion', () => {
    it('returns 409 with code TEMPLATE_STALE', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `stale-lock-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);

      const createBody = jsonBody<TemplateEditBody>(createRes);
      const templateId: string = createBody.templateId;
      const lockVersion0: number = createBody.lockVersion;
      createdTemplateIds.push(templateId);

      // First PUT — succeeds and bumps lockVersion
      await request(httpServer(app))
        .put(`/templates/${templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          lockVersion: lockVersion0,
          graph: { nodes: [], edges: [] },
        })
        .expect(200);

      // Second PUT with the stale lockVersion
      const staleRes = await request(httpServer(app))
        .put(`/templates/${templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          lockVersion: lockVersion0, // stale — was already bumped
          graph: { nodes: [], edges: [] },
        })
        .expect(409);

      expect(jsonBody(staleRes)).toMatchObject({ code: 'TEMPLATE_STALE' });
    });
  });

  // ─── 3. Both graph and sourceFlowId → 400 BOTH_GRAPH_AND_SOURCE ─────────────

  describe('PUT /templates/:id — both graph and sourceFlowId', () => {
    it('returns 400 with code BOTH_GRAPH_AND_SOURCE', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `both-graph-source-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);

      const createBody = jsonBody<TemplateEditBody>(createRes);
      const templateId: string = createBody.templateId;
      const lockVersion: number = createBody.lockVersion;
      createdTemplateIds.push(templateId);

      const badRes = await request(httpServer(app))
        .put(`/templates/${templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          lockVersion,
          graph: { nodes: [], edges: [] },
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(400);

      expect(jsonBody(badRes)).toMatchObject({ code: 'BOTH_GRAPH_AND_SOURCE' });
    });
  });

  // ─── 4. Neither graph nor sourceFlowId → 400 NEITHER_GRAPH_NOR_SOURCE ──────

  describe('PUT /templates/:id — neither graph nor sourceFlowId', () => {
    it('returns 400 with code NEITHER_GRAPH_NOR_SOURCE', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `neither-graph-source-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);

      const createBody = jsonBody<TemplateEditBody>(createRes);
      const templateId: string = createBody.templateId;
      const lockVersion: number = createBody.lockVersion;
      createdTemplateIds.push(templateId);

      const badRes = await request(httpServer(app))
        .put(`/templates/${templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          lockVersion,
          // neither graph nor sourceFlowId
        })
        .expect(400);

      expect(jsonBody(badRes)).toMatchObject({ code: 'NEITHER_GRAPH_NOR_SOURCE' });
    });
  });

  // ─── 5. POST test-run → ephemeral flow; run.completed → cleanup ─────────────

  describe('POST /organizations/:orgId/flows/test-run', () => {
    it('returns 201 with runId + ephemeralFlowId; ephemeral flow has isEphemeralTestRun = true', async () => {
      // First create a PLATFORM template to reference
      const tmplRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `test-run-tmpl-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const tmplId = jsonBody<TemplateEditBody>(tmplRes).templateId;
      createdTemplateIds.push(tmplId);

      const res = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/flows/test-run`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          templateId: tmplId,
          graph: { nodes: [{ id: 'n1', type: 'echo', position: { x: 0, y: 0 }, data: {} }], edges: [] },
        })
        .expect(201);

      const testRunBody = jsonBody<TestRunBody>(res);
      expect(testRunBody.runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(testRunBody.ephemeralFlowId).toMatch(/^[0-9a-f-]{36}$/);

      const ephFlowId: string = testRunBody.ephemeralFlowId;

      // Verify the ephemeral flow row exists with correct flag
      const flow = await ds.getRepository(Flow).findOne({ where: { flowId: ephFlowId } });
      expect(flow).not.toBeNull();
      expect(flow?.isEphemeralTestRun).toBe(true);

      // No worker runs here: the run ends as one would write it. A run that has not ended stays for the sweep.
      await ds.getRepository(FlowRun).update({ flowRunId: testRunBody.runId }, { status: RunStatusENUM.SUCCEEDED, finishedAt: new Date() });

      // Simulate run.completed terminal event by calling the listener directly.
      // emitter.emitAsync goes through NestJS event-emitter machinery which may
      // route the event via EventEmitter2 metadata rather than the @OnEvent
      // decorator — calling the service method directly is the reliable approach
      // in e2e tests.
      await testRunService.onRunTerminal({ flowId: ephFlowId });

      // It leaves the lists, and its run can still be looked at. (svc-109-01)
      expect(await ds.getRepository(Flow).findOne({ where: { flowId: ephFlowId } })).toBeNull();
      await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/runs/${testRunBody.runId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      await request(httpServer(app)).delete(`/organizations/${orgA.org.organizationId}/flows/${ephFlowId}/ephemeral`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);
      expect(await ds.getRepository(Flow).findOne({ where: { flowId: ephFlowId }, withDeleted: true })).toBeNull();
      expect(await ds.getRepository(FlowVersion).findOne({ where: { flowId: ephFlowId } })).toBeNull();
      expect(await ds.getRepository(FlowRun).findOne({ where: { flowId: ephFlowId } })).toBeNull();
    });

    it('returns 403 when caller lacks TEMPLATE_EDIT or FLOW_EXECUTE', async () => {
      const tmplRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `test-run-403-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const tmplId = jsonBody<TemplateEditBody>(tmplRes).templateId;
      createdTemplateIds.push(tmplId);

      await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/flows/test-run`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({
          templateId: tmplId,
          graph: { nodes: [], edges: [] },
        })
        .expect(403);
    });
  });

  // ─── 6. DELETE :flowId/ephemeral on non-ephemeral flow → 404 ────────────────

  describe('DELETE /organizations/:orgId/flows/:flowId/ephemeral', () => {
    it('returns 404 when target flow is not ephemeral', async () => {
      // orgA.flow is a real (non-ephemeral) flow seeded in beforeAll
      const realFlowId = orgA.flow.flowId;

      await request(httpServer(app)).delete(`/organizations/${orgA.org.organizationId}/flows/${realFlowId}/ephemeral`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(404);
    });

    it('returns 204 and removes the ephemeral flow when isEphemeralTestRun = true', async () => {
      const tmplRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `eph-delete-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const tmplId = jsonBody<TemplateEditBody>(tmplRes).templateId;
      createdTemplateIds.push(tmplId);

      // Create an ephemeral flow via POST test-run
      const kickoffRes = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/flows/test-run`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          templateId: tmplId,
          graph: { nodes: [], edges: [] },
        })
        .expect(201);

      const ephFlowId: string = jsonBody<TestRunBody>(kickoffRes).ephemeralFlowId;

      // Delete it via the ephemeral DELETE route
      await request(httpServer(app)).delete(`/organizations/${orgA.org.organizationId}/flows/${ephFlowId}/ephemeral`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);

      // Confirm gone from DB
      const flow = await ds.getRepository(Flow).findOne({ where: { flowId: ephFlowId } });
      expect(flow).toBeNull();
      expect(await ds.getRepository(FlowVersion).findOne({ where: { flowId: ephFlowId } })).toBeNull();
      expect(await ds.getRepository(FlowRun).findOne({ where: { flowId: ephFlowId } })).toBeNull();
    });

    it('returns 404 and does NOT delete the flow when :orgId does not match flow.organizationId (cross-org leak prevention)', async () => {
      // Seed a second org + ephemeral flow in orgB
      const orgB = await seedOrgAndFlow(ds);

      // Bootstrap a platform admin with TEMPLATE_EDIT + FLOW_EXECUTE in BOTH orgs
      // so the permission guard passes and the org-scope check is the gate being tested.
      const adminBothOrgs = await bootstrapPlatformAdminWithFlowExecute(ds, jwt, orgB.org.organizationId);

      // Create an ephemeral flow in orgB
      const tmplRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${adminBothOrgs.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `cross-org-eph-${Date.now()}`,
          sourceFlowId: orgB.flow.flowId,
        })
        .expect(201);
      const tmplId = jsonBody<TemplateEditBody>(tmplRes).templateId;
      createdTemplateIds.push(tmplId);

      const kickoffRes = await request(httpServer(app))
        .post(`/organizations/${orgB.org.organizationId}/flows/test-run`)
        .set('Authorization', `Bearer ${adminBothOrgs.accessToken}`)
        .send({
          templateId: tmplId,
          graph: { nodes: [], edges: [] },
        })
        .expect(201);

      const ephFlowOrgB: string = jsonBody<TestRunBody>(kickoffRes).ephemeralFlowId;

      // Caller attacks orgA path with orgB's flowId — platformAdmin has TEMPLATE_EDIT + FLOW_EXECUTE in orgA
      await request(httpServer(app)).delete(`/organizations/${orgA.org.organizationId}/flows/${ephFlowOrgB}/ephemeral`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(404);

      // Verify orgB's ephemeral flow was NOT deleted
      const stillThere = await ds.getRepository(Flow).findOne({ where: { flowId: ephFlowOrgB } });
      expect(stillThere).toBeTruthy();

      // Cleanup
      await cleanupEphemeralFlows(ds, orgB.org.organizationId);
      await deletePlatformAdminUser(ds, adminBothOrgs);
      await deleteSeededOrg(ds, orgB.org.organizationId);
    });
  });

  // ─── 7. kickoff() rolls back atomically against real DataSource ────────────
  //
  // The unit test for TemplateTestRunService stubs out DataSource.transaction,
  // so it can't catch a real Postgres rollback. Verify against the real DB
  // that when RunsEnqueueService.kickoffWithinTransaction throws, no
  // ephemeral Flow / FlowVersion / FlowRun rows are persisted.
  describe('TemplateTestRunService.kickoff() — rollback against real DataSource', () => {
    it('rolls back the entire transaction when kickoffWithinTransaction throws', async () => {
      // Seed a template to anchor the rollback assertion via basedOnTemplateId
      const tmplRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `rollback-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const templateId: string = jsonBody<TemplateEditBody>(tmplRes).templateId;
      createdTemplateIds.push(templateId);

      const beforeFlows = await ds.getRepository(Flow).count({ where: { basedOnTemplateId: templateId } });
      expect(beforeFlows).toBe(0);

      const enqueueSpy = jest.spyOn(runsEnqueueService, 'kickoffWithinTransaction').mockRejectedValueOnce(new Error('forced kickoff failure'));
      const enqueueRunSpy = jest.spyOn(runsEnqueueService, 'enqueueRun');

      await expect(testRunService.kickoff(orgA.org.organizationId, templateId, { nodes: [], edges: [] }, { userId: platformAdmin.user.userId })).rejects.toThrow('forced kickoff failure');

      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      // Post-commit enqueue must NOT fire when the transaction rolled back
      expect(enqueueRunSpy).not.toHaveBeenCalled();

      // No ephemeral Flow row for this template
      const afterFlows = await ds.getRepository(Flow).find({ where: { basedOnTemplateId: templateId } });
      expect(afterFlows).toHaveLength(0);

      // And no orphan FlowVersion / FlowRun rows linked to that template's org
      // either (we didn't get a flowId, so we assert by org + isEphemeralTestRun)
      const orphanFlows = await ds.getRepository(Flow).find({
        where: { organizationId: orgA.org.organizationId, isEphemeralTestRun: true },
      });
      expect(orphanFlows).toHaveLength(0);

      enqueueSpy.mockRestore();
      enqueueRunSpy.mockRestore();
    });
  });
});
