import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import request from 'supertest';
import { Category, Flow, FlowVersion, Permission, PermissionENUM, Role, RoleENUM, RoleMembership, RolePermission, Template, TemplateScopeENUM, TemplateStatusENUM, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { TEMPLATE_CREATED, TEMPLATE_UPDATED, TEMPLATE_ARCHIVED, TEMPLATE_UNARCHIVED, TEMPLATE_DELETED } from '../src/templates/events/template.events.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { jsonBody, httpServer } from './helpers/http.js';

// ─── Response body shapes returned by the template endpoints ─────────────────
// The controller serialises Template entities; GET also expands the snapshot
// graph (`nodes`), and DELETE conflicts surface `referencingFlowIds`.
// A component's saved field values live FLAT at `node.data[fieldName]` (sibling
// of `componentId`) — SVC-SEC-146/152. The blanker DELETES a blanked key, so an
// absent key (not `value: ''`) is the post-blanking shape.
interface TemplateGraphNode {
  id: string;
  data: Record<string, unknown>;
}
interface TemplateBody {
  templateId: string;
  scope: TemplateScopeENUM;
  organizationId: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  updatedAt: string;
  updatedBy: string;
  lockVersion: number;
  status: TemplateStatusENUM;
  categories: { categoryId: string }[];
  nodes: TemplateGraphNode[];
  referencingFlowIds: string[];
}

// ─── Platform-admin bootstrapper ─────────────────────────────────────────────

interface PlatformAdminUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
}

async function bootstrapPlatformAdmin(ds: DataSource, jwt: JwtService): Promise<PlatformAdminUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-tmpl-platform-${stamp}@e2e.test`,
      name: `e2e-tmpl-platform-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  const platformAdminRole = await roleRepo.findOneOrFail({
    where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
  });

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

  // FLOW_EDIT as the seeded role has it: without it svc keeps every hidden value out of a template (svc-948-01).
  const platformPerms = [
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.FLOW_EDIT,
    PermissionENUM.TEMPLATE_CREATE_PLATFORM,
    PermissionENUM.TEMPLATE_CREATE_ORG,
    PermissionENUM.TEMPLATE_EDIT,
    PermissionENUM.TEMPLATE_DELETE,
    PermissionENUM.CATEGORY_MANAGE,
  ].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId: null, permissions: platformPerms }],
    },
    {
      secret: process.env.JWT_ACCESS_SECRET ?? 'e2e-access-secret-with-enough-entropy-for-prod-check',
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

async function deletePlatformAdmin(ds: DataSource, u: PlatformAdminUser): Promise<void> {
  await ds.getRepository(RoleMembership).delete({ roleMembershipId: u.roleMembershipId });
  await ds.getRepository(User).delete({ userId: u.user.userId });
}

// ─── Flat component node for blanking tests (SVC-SEC-146/152) ─────────────────
// Field values sit FLAT on `data` beside `componentId`. `e2e.test_component` has
// no manifest, so classification falls to the CONTENT heuristic: a secret-shaped
// value is server-authoritatively blanked (deleted); a normal value is kept
// unless the client opts it into `blankedFields`.

function makeFlatNode(nodeId: string, fields: Record<string, unknown>) {
  return {
    id: nodeId,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { componentId: 'e2e.test_component', ...fields },
  };
}

// A detectable, secret-shaped value (Anthropic vendor prefix) — caught by the
// content heuristic and therefore blanked with no client opt-in required.
const E2E_SECRET_VALUE = 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS';

// ─── Seed a flow with a specific graph ───────────────────────────────────────

async function seedFlowWithNodes(ds: DataSource, organizationId: string, nodes: unknown[]): Promise<Flow> {
  // Flow.data is no longer a column post-versioning. Create a FlowVersion
  // for the graph and wire publishedVersionId so template snapshotting can
  // resolve the source graph via _loadPublishedGraph.
  const flow = await ds.getRepository(Flow).save(
    ds.getRepository(Flow).create({
      organizationId,
      name: `e2e-tmpl-flow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      isActive: true,
    }),
  );
  // Reuse an existing user as createdByUserId (any valid user satisfies the FK).
  const seedUser = await ds.getRepository(User).findOne({ where: {} });
  if (!seedUser) throw new Error('seedFlowWithNodes: no users exist; bootstrap one first');
  const v1 = await ds.getRepository(FlowVersion).save(
    ds.getRepository(FlowVersion).create({
      organizationId,
      flowId: flow.flowId,
      versionNumber: 1,
      data: { nodes: nodes as never, edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      publishedAt: new Date(),
      createdByUserId: seedUser.userId,
    }),
  );
  await ds.getRepository(Flow).update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
  flow.publishedVersionId = v1.flowVersionId;
  flow.draftVersionId = v1.flowVersionId;
  return flow;
}

// ─── Clean up templates created during tests ─────────────────────────────────

async function deleteTemplates(ds: DataSource, templateIds: string[]): Promise<void> {
  if (templateIds.length === 0) return;
  for (const templateId of templateIds) {
    await ds.getRepository(Template).delete({ templateId });
  }
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe('Templates (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let emitter: EventEmitter2;

  // Two org fixtures for cross-org isolation tests
  let orgA: SeededFixture;
  let orgB: SeededFixture;

  let platformAdmin: PlatformAdminUser;
  // ADMIN in orgA — v1: no template write permissions
  let adminA: BootstrappedUser;
  // Second ADMIN in orgA — for "another person's template" tests
  let adminA2: BootstrappedUser;
  // ADMIN in orgB — should not see orgA templates
  let adminB: BootstrappedUser;
  // VIEWER in orgA — no template permissions
  let viewerA: BootstrappedUser;
  // MEMBER in orgA — v1: no template write permissions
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

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);

    platformAdmin = await bootstrapPlatformAdmin(ds, jwt);

    // v1: org users have no template write permissions — PLATFORM_ADMIN only.
    adminA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);

    adminA2 = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);

    adminB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);

    viewerA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ], RoleENUM.VIEWER);

    memberA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.MEMBER);
  }, 60_000);

  afterAll(async () => {
    await deleteTemplates(ds, createdTemplateIds);
    await deletePlatformAdmin(ds, platformAdmin);
    await deleteBootstrappedUser(ds, adminA);
    await deleteBootstrappedUser(ds, adminA2);
    await deleteBootstrappedUser(ds, adminB);
    await deleteBootstrappedUser(ds, viewerA);
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  afterEach(() => {
    emitter.removeAllListeners();
    jest.clearAllMocks();
  });

  // ─── 1. Save-as-template happy path ─────────────────────────────────────────

  describe('Save-as-template happy paths', () => {
    it('platform admin creates a PLATFORM-scoped template', async () => {
      const emitted: unknown[] = [];
      emitter.on(TEMPLATE_CREATED, (p) => emitted.push(p));

      const res = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `platform-tmpl-happy-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const body = jsonBody<TemplateBody>(res);

      expect(body.templateId).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.scope).toBe(TemplateScopeENUM.PLATFORM);
      expect(body.organizationId).toBeNull();
      createdTemplateIds.push(body.templateId);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        templateId: body.templateId,
        scope: TemplateScopeENUM.PLATFORM,
        actorUserId: platformAdmin.user.userId,
      });
    });

    it('platform admin creates an ORG-scoped template via org route', async () => {
      // v1: only PLATFORM_ADMIN can create templates in any scope.
      const emitted: unknown[] = [];
      emitter.on(TEMPLATE_CREATED, (p) => emitted.push(p));

      const res = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name: `org-tmpl-happy-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const body = jsonBody<TemplateBody>(res);

      expect(body.templateId).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.scope).toBe(TemplateScopeENUM.ORG);
      expect(body.organizationId).toBe(orgA.org.organizationId);
      createdTemplateIds.push(body.templateId);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        templateId: body.templateId,
        organizationId: orgA.org.organizationId,
        actorUserId: platformAdmin.user.userId,
      });
    });
  });

  // ─── 2. Cross-org isolation ──────────────────────────────────────────────────

  describe('Cross-org isolation', () => {
    it('member of org B cannot GET an ORG-scoped template belonging to org A (404 not 403)', async () => {
      // Platform admin creates an ORG template for orgA (v1: only PLATFORM_ADMIN can create)
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name: `cross-org-read-test-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      // orgB member tries to GET it — should get 404 (existence leak avoidance)
      await request(httpServer(app)).get(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${adminB.accessToken}`).expect(404);
    });

    it('member of org B does not see org A templates in GET /templates listing', async () => {
      const name = `cross-org-list-${Date.now()}`;
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      const listRes = await request(httpServer(app)).get('/templates').set('Authorization', `Bearer ${adminB.accessToken}`).expect(200);

      const ids: string[] = jsonBody<TemplateBody[]>(listRes).map((t) => t.templateId);
      expect(ids).not.toContain(createBody.templateId);
    });
  });

  // ─── 3. 409 overwrite path ───────────────────────────────────────────────────

  describe('409 overwrite path', () => {
    it('second POST with same name → 409; PUT with conflicting templateId → 200', async () => {
      const name = `overwrite-test-${Date.now()}`;

      const first = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const firstBody = jsonBody<TemplateBody>(first);
      createdTemplateIds.push(firstBody.templateId);
      const firstUpdatedAt: string = firstBody.updatedAt;

      // Second POST with same name → 409
      await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(409);

      // PUT the existing template (full overwrite with same name, different description)
      // Wait 1ms to ensure updatedAt differs
      await new Promise((r) => setTimeout(r, 10));

      const putRes = await request(httpServer(app))
        .put(`/templates/${firstBody.templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name,
          description: 'new description',
          sourceFlowId: orgA.flow.flowId,
          lockVersion: firstBody.lockVersion,
        })
        .expect(200);
      const putBody = jsonBody<TemplateBody>(putRes);

      expect(putBody.description).toBe('new description');
      expect(putBody.updatedBy).toBe(platformAdmin.user.userId);
      // updatedAt should have changed (or equal — DB may not advance sub-ms)
      expect(new Date(putBody.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(firstUpdatedAt).getTime());
    });
  });

  // ─── 4. Archive cycle ────────────────────────────────────────────────────────

  describe('Archive cycle', () => {
    it('archived template is excluded from default list; unarchive restores it', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `archive-cycle-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);
      const templateId: string = createBody.templateId;

      // Archive it
      const archiveEmitted: unknown[] = [];
      emitter.on(TEMPLATE_ARCHIVED, (p) => archiveEmitted.push(p));

      const archiveRes = await request(httpServer(app)).post(`/templates/${templateId}/archive`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(201);

      expect(jsonBody<TemplateBody>(archiveRes).status).toBe(TemplateStatusENUM.ARCHIVED);
      expect(archiveEmitted).toHaveLength(1);
      expect(archiveEmitted[0]).toMatchObject({
        templateId,
        actorUserId: platformAdmin.user.userId,
      });

      // Default GET /templates listing should exclude archived template
      const listRes = await request(httpServer(app)).get('/templates').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const listedIds = jsonBody<TemplateBody[]>(listRes).map((t) => t.templateId);
      expect(listedIds).not.toContain(templateId);

      // Unarchive it
      const unarchiveEmitted: unknown[] = [];
      emitter.on(TEMPLATE_UNARCHIVED, (p) => unarchiveEmitted.push(p));

      const unarchiveRes = await request(httpServer(app)).post(`/templates/${templateId}/unarchive`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(201);

      expect(jsonBody<TemplateBody>(unarchiveRes).status).toBe(TemplateStatusENUM.ACTIVE);
      expect(unarchiveEmitted).toHaveLength(1);

      // Should appear in listing again
      const listRes2 = await request(httpServer(app)).get('/templates').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const listedIds2 = jsonBody<TemplateBody[]>(listRes2).map((t) => t.templateId);
      expect(listedIds2).toContain(templateId);
    });
  });

  // ─── 5. Hard delete blocked by FK ───────────────────────────────────────────

  describe('Hard delete blocked by FK', () => {
    it('returns 409 with referencingFlowIds when a flow references the template', async () => {
      const deleteEmitted: unknown[] = [];
      emitter.on(TEMPLATE_DELETED, (p) => deleteEmitted.push(p));

      // Create the template
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `fk-guard-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const templateId: string = jsonBody<TemplateBody>(createRes).templateId;
      createdTemplateIds.push(templateId);

      // Insert a flow directly via DataSource pointing at this template.
      // Flow has no `data` column — graph lives on FlowVersion.
      const refFlow: Flow = await ds.getRepository(Flow).save(
        ds.getRepository(Flow).create({
          organizationId: orgA.org.organizationId,
          name: `ref-flow-fk-${Date.now()}`,
          isActive: true,
          basedOnTemplateId: templateId,
        }),
      );

      try {
        const deleteRes = await request(httpServer(app)).delete(`/templates/${templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(409);

        expect(jsonBody<TemplateBody>(deleteRes).referencingFlowIds).toEqual(expect.arrayContaining([refFlow.flowId]));
        // Delete event should NOT be emitted since the delete was rejected
        expect(deleteEmitted).toHaveLength(0);
      } finally {
        // Clean up the referencing flow first (FK order)
        await ds.getRepository(Flow).delete({ flowId: refFlow.flowId });
      }
    });

    it('hard delete succeeds when no flows reference the template', async () => {
      const deleteEmitted: unknown[] = [];
      emitter.on(TEMPLATE_DELETED, (p) => deleteEmitted.push(p));

      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `no-fk-delete-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const templateId: string = jsonBody<TemplateBody>(createRes).templateId;
      // Do NOT push to createdTemplateIds — we're deleting it here

      await request(httpServer(app)).delete(`/templates/${templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);

      expect(deleteEmitted).toHaveLength(1);
      expect(deleteEmitted[0]).toMatchObject({ templateId, actorUserId: platformAdmin.user.userId });
    });
  });

  // ─── 6. Field blanking — server enforcement (SVC-SEC-146/152) ───────────────

  describe('Field blanking — server enforcement', () => {
    it('always DELETES a secret-shaped field value even when blankedFields is empty', async () => {
      const node = makeFlatNode('n1', { api_key: E2E_SECRET_VALUE, webhook_url: 'https://hooks.example.com/webhook' });
      const flow = await seedFlowWithNodes(ds, orgA.org.organizationId, [node]);

      try {
        const createRes = await request(httpServer(app))
          .post('/templates')
          .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
          .send({
            scope: TemplateScopeENUM.PLATFORM,
            name: `blanking-server-${Date.now()}`,
            sourceFlowId: flow.flowId,
            blankedFields: [],
          })
          .expect(201);
        const createBody = jsonBody<TemplateBody>(createRes);
        createdTemplateIds.push(createBody.templateId);

        // Re-fetch template
        const getRes = await request(httpServer(app)).get(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

        const tmplNode = jsonBody<TemplateBody>(getRes).nodes.find((n) => n.id === 'n1');
        expect(tmplNode).toBeDefined();
        // api_key is secret-shaped → server-authoritatively DELETED (flat key gone).
        expect(tmplNode?.data.api_key).toBeUndefined();
        // webhook_url is a normal value, not opted-in → preserved verbatim.
        expect(tmplNode?.data.webhook_url).toBe('https://hooks.example.com/webhook');
        // The stored graph carries no trace of the secret.
        expect(JSON.stringify(tmplNode?.data)).not.toContain(E2E_SECRET_VALUE);
      } finally {
        await ds.getRepository(Flow).delete({ flowId: flow.flowId });
      }
    });
  });

  // ─── 7. Field blanking — client opt-in ───────────────────────────────────────

  describe('Field blanking — client opt-in', () => {
    it('DELETES a non-secret field when listed in blankedFields (and always deletes a secret-shaped field)', async () => {
      const node = makeFlatNode('n2', { api_key: E2E_SECRET_VALUE, webhook_url: 'https://custom.webhook.io' });
      const flow = await seedFlowWithNodes(ds, orgA.org.organizationId, [node]);

      try {
        const createRes = await request(httpServer(app))
          .post('/templates')
          .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
          .send({
            scope: TemplateScopeENUM.PLATFORM,
            name: `blanking-client-${Date.now()}`,
            sourceFlowId: flow.flowId,
            blankedFields: [{ nodeId: 'n2', fieldName: 'webhook_url' }],
          })
          .expect(201);
        const createBody = jsonBody<TemplateBody>(createRes);
        createdTemplateIds.push(createBody.templateId);

        const getRes = await request(httpServer(app)).get(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

        const tmplNode = jsonBody<TemplateBody>(getRes).nodes.find((n) => n.id === 'n2');
        expect(tmplNode).toBeDefined();
        // webhook_url was opted-in for blanking → deleted.
        expect(tmplNode?.data.webhook_url).toBeUndefined();
        // api_key is secret-shaped → always deleted (server-authoritative).
        expect(tmplNode?.data.api_key).toBeUndefined();
      } finally {
        await ds.getRepository(Flow).delete({ flowId: flow.flowId });
      }
    });
  });

  // ─── 8. Per-scope name uniqueness ────────────────────────────────────────────

  describe('Per-scope name uniqueness', () => {
    it('two ORG templates with the same name in different orgs both succeed', async () => {
      // v1: platform admin creates both (only PLATFORM_ADMIN has TEMPLATE_CREATE_ORG)
      const name = `same-name-diff-orgs-${Date.now()}`;

      const resA = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const resABody = jsonBody<TemplateBody>(resA);
      createdTemplateIds.push(resABody.templateId);

      // Create a flow in orgB to use as source. Flow.data isn't a column post-versioning;
      // template snapshot needs publishedVersion, so we wire a FlowVersion explicitly.
      const flowB = await seedFlowWithNodes(ds, orgB.org.organizationId, []);

      try {
        const resB = await request(httpServer(app))
          .post(`/organizations/${orgB.org.organizationId}/templates`)
          .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
          .send({
            scope: TemplateScopeENUM.ORG,
            organizationId: orgB.org.organizationId,
            name,
            sourceFlowId: flowB.flowId,
          })
          .expect(201);
        const resBBody = jsonBody<TemplateBody>(resB);
        createdTemplateIds.push(resBBody.templateId);

        expect(resABody.templateId).not.toBe(resBBody.templateId);
      } finally {
        // Drop FK pointers so flow_versions can be deleted, then clean up.
        await ds.getRepository(Flow).update({ flowId: flowB.flowId }, { publishedVersionId: null, draftVersionId: null });
        await ds.getRepository(FlowVersion).delete({ flowId: flowB.flowId });
        await ds.getRepository(Flow).delete({ flowId: flowB.flowId });
      }
    });

    it('same name in same org → 409', async () => {
      // v1: platform admin creates both (only PLATFORM_ADMIN has TEMPLATE_CREATE_ORG)
      const name = `same-name-same-org-${Date.now()}`;

      const first = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      createdTemplateIds.push(jsonBody<TemplateBody>(first).templateId);

      await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(409);
    });
  });

  // ─── 9. Categories M2M ────────────────────────────────────────────────────────

  describe('Categories M2M', () => {
    let catA: Category;
    let catB: Category;
    let catC: Category;

    beforeAll(async () => {
      const catRepo = ds.getRepository(Category);
      catA = await catRepo.save(catRepo.create({ name: `m2m-a-${Date.now()}`, icon: 'a', color: 'BLUE' }));
      catB = await catRepo.save(catRepo.create({ name: `m2m-b-${Date.now()}`, icon: 'b', color: 'AMBER' }));
      catC = await catRepo.save(catRepo.create({ name: `m2m-c-${Date.now()}`, icon: 'c', color: 'ROSE' }));
    });

    afterAll(async () => {
      const catRepo = ds.getRepository(Category);
      await catRepo.delete({ categoryId: catA.categoryId });
      await catRepo.delete({ categoryId: catB.categoryId });
      await catRepo.delete({ categoryId: catC.categoryId });
    });

    it('POST with categoryIds=[A,B] and GET returns both; PUT with categoryIds=[B,C] replaces set', async () => {
      // Create with A and B
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `m2m-template-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
          categoryIds: [catA.categoryId, catB.categoryId],
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      const categoryIds1: string[] = createBody.categories.map((c) => c.categoryId);
      expect(categoryIds1).toEqual(expect.arrayContaining([catA.categoryId, catB.categoryId]));
      expect(categoryIds1).toHaveLength(2);

      // GET confirms
      const getRes = await request(httpServer(app)).get(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      const getIds: string[] = jsonBody<TemplateBody>(getRes).categories.map((c) => c.categoryId);
      expect(getIds).toEqual(expect.arrayContaining([catA.categoryId, catB.categoryId]));

      // PUT replaces with B and C
      const putRes = await request(httpServer(app))
        .put(`/templates/${createBody.templateId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          name: createBody.name,
          sourceFlowId: orgA.flow.flowId,
          categoryIds: [catB.categoryId, catC.categoryId],
          lockVersion: createBody.lockVersion,
        })
        .expect(200);

      const categoryIds2: string[] = jsonBody<TemplateBody>(putRes).categories.map((c) => c.categoryId);
      expect(categoryIds2).toEqual(expect.arrayContaining([catB.categoryId, catC.categoryId]));
      expect(categoryIds2).not.toContain(catA.categoryId);
    });
  });

  // ─── 10. Permission gates ─────────────────────────────────────────────────────

  describe('Permission gates', () => {
    it('VIEWER cannot create a template (403)', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${viewerA.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name: `viewer-cant-create-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(403);
    });

    // v1: MEMBER no longer holds TEMPLATE_CREATE_ORG — expect 403.
    // When v2 opens template authorship to org members, re-enable the 201 assertion.
    it('MEMBER cannot create an org template in v1 (403)', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name: `member-create-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(403);
    });

    // v1: ADMIN no longer holds TEMPLATE_EDIT/TEMPLATE_DELETE — expect 403.
    it('ADMIN cannot PATCH templates in v1 (403)', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `admin-patch-guard-test-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      await request(httpServer(app))
        .patch(`/templates/${createBody.templateId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ name: `hacked-${Date.now()}` })
        .expect(403);
    });

    it('org-scoped user (MEMBER) cannot PATCH templates in v1 (403)', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `member-patch-guard-test-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      // memberA has no template permissions at all in v1 → 403 at the guard boundary.
      await request(httpServer(app))
        .patch(`/templates/${createBody.templateId}`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ name: `hacked-${Date.now()}` })
        .expect(403);
    });

    it('platform admin can edit an ORG-scoped template (canEditTemplate: platform admin check)', async () => {
      // v1: platform admin creates the ORG template (only PLATFORM_ADMIN can author templates).
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgA.org.organizationId}/templates`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.ORG,
          organizationId: orgA.org.organizationId,
          name: `platform-owned-org-template-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      // platformAdmin can also edit it
      const patchRes = await request(httpServer(app)).patch(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ description: 'edited by platform admin' }).expect(200);

      expect(jsonBody<TemplateBody>(patchRes).description).toBe('edited by platform admin');
    });
  });

  // ─── 11. PATCH null-clear semantics ─────────────────────────────────────────

  describe('PATCH null-clear semantics', () => {
    it('PATCH with { description: null } clears description', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `patch-null-clear-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
          description: 'original description',
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      const emitted: unknown[] = [];
      emitter.on(TEMPLATE_UPDATED, (p) => emitted.push(p));

      const patchRes = await request(httpServer(app)).patch(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ description: null }).expect(200);

      expect(jsonBody<TemplateBody>(patchRes).description).toBeNull();
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        templateId: createBody.templateId,
        actorUserId: platformAdmin.user.userId,
      });
    });

    it('PATCH with {} leaves all fields untouched', async () => {
      const createRes = await request(httpServer(app))
        .post('/templates')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          scope: TemplateScopeENUM.PLATFORM,
          name: `patch-noop-${Date.now()}`,
          sourceFlowId: orgA.flow.flowId,
          description: 'should remain',
          icon: 'star',
        })
        .expect(201);
      const createBody = jsonBody<TemplateBody>(createRes);
      createdTemplateIds.push(createBody.templateId);

      const patchRes = await request(httpServer(app)).patch(`/templates/${createBody.templateId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({}).expect(200);
      const patchBody = jsonBody<TemplateBody>(patchRes);

      expect(patchBody.description).toBe('should remain');
      expect(patchBody.icon).toBe('star');
      expect(patchBody.name).toBe(createBody.name);
    });
  });

  // ─── 12. GET /templates — 401 without auth ───────────────────────────────────

  describe('Auth guard', () => {
    it('GET /templates returns 401 without auth', async () => {
      await request(httpServer(app)).get('/templates').expect(401);
    });

    it('GET /templates/:id returns 401 without auth', async () => {
      await request(httpServer(app)).get('/templates/00000000-0000-0000-0000-000000000000').expect(401);
    });

    it('POST /templates returns 401 without auth', async () => {
      await request(httpServer(app)).post('/templates').send({ scope: TemplateScopeENUM.PLATFORM, name: 'no-auth', sourceFlowId: '00000000-0000-0000-0000-000000000000' }).expect(401);
    });
  });
});
