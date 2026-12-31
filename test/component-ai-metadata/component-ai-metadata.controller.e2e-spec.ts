import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Permission, PermissionENUM, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import type { ComponentAIMetadataRowDTO } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { ALL_MANIFESTS } from '../../src/catalog/catalog.js';
import { AppModule } from '../../src/app.module.js';
import { ComponentAIMetadata } from '../../src/component-ai-metadata/entities/component-ai-metadata.entity.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { httpServer, jsonBody } from '../helpers/http.js';

const ANY_KNOWN_COMPONENT_ID = ALL_MANIFESTS[0].componentId;
const FAKE_ORPHAN_ID = 'test.fake_orphan_for_e2e';

/**
 * Option C: inline platform-admin bootstrapper.
 *
 * The PermissionsRESTGuard evaluates `entry.organizationId === null` for
 * routes that have no `:orgId` path parameter (i.e. /admin/ routes). The
 * existing bootstrapTestUser always mints a JWT with the supplied org's ID.
 * Platform-admin permissions must come from a NULL-org membership entry in the
 * JWT, so we write a dedicated helper here that creates that entry.
 */
interface PlatformAdminUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
}

async function bootstrapPlatformAdminUser(ds: DataSource, jwt: JwtService): Promise<PlatformAdminUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-platform-admin-${stamp}@e2e.test`,
      name: `e2e-platform-admin-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  // The PLATFORM_ADMIN role is seeded by RbacSeedService.onApplicationBootstrap.
  const platformAdminRole = await roleRepo.findOneOrFail({
    where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
  });

  // organizationId: undefined → stored as NULL in DB (platform-scoped membership).
  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId: undefined,
      roleId: platformAdminRole.roleId,
      isActive: true,
    }),
  );

  // Resolve the PLATFORM_ADMIN permission row to put in the JWT payload.
  const allPerms = await permRepo.find();
  const permByEnum = new Map(allPerms.map((p) => [p.permissionENUM, p]));
  const grantedRolePerms = await rolePermRepo.find({
    where: { role: { roleId: platformAdminRole.roleId } },
    relations: {
      permission: true,
    },
  });
  const grantedPermIds = new Set(grantedRolePerms.map((rp) => rp.permission?.permissionId).filter((id): id is string => !!id));
  const granted = [PermissionENUM.PLATFORM_ADMIN].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  // organizationId: null in the JWT payload — guard requires this for platform routes.
  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId: null, permissions: granted }],
    },
    {
      // JWT_ACCESS_SECRET is guaranteed by test/setup-env-vars.ts — no fallback
      // literal so a missing env fails loudly rather than diverging from the app.
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

async function deletePlatformAdminUser(ds: DataSource, u: PlatformAdminUser): Promise<void> {
  await ds.getRepository(RoleMembership).delete({ roleMembershipId: u.roleMembershipId });
  await ds.getRepository(User).delete({ userId: u.user.userId });
}

describe('/admin/component-ai-metadata (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let admin: PlatformAdminUser;
  let nonAdmin: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    org = await seedOrgAndFlow(ds);
    admin = await bootstrapPlatformAdminUser(ds, jwt);
    nonAdmin = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
  });

  afterEach(async () => {
    // Scoped cleanup: delete only the rows this suite may have created.
    // Previously this called repository.clear() which issued an unscoped TRUNCATE
    // of the entire platform-global table, potentially wiping rows created by
    // other suites if e2e tests are ever parallelized.
    await ds.getRepository(ComponentAIMetadata).delete([{ componentId: ANY_KNOWN_COMPONENT_ID }, { componentId: FAKE_ORPHAN_ID }]);
  });

  afterAll(async () => {
    await deletePlatformAdminUser(ds, admin);
    await deleteBootstrappedUser(ds, nonAdmin);
    await deleteSeededOrg(ds, org.org.organizationId);
    await app.close();
  });

  describe('auth gating', () => {
    it('GET 401 without auth', async () => {
      await request(httpServer(app)).get('/admin/component-ai-metadata').expect(401);
    });

    it('GET 403 for non-platform-admin', async () => {
      await request(httpServer(app)).get('/admin/component-ai-metadata').set('Authorization', `Bearer ${nonAdmin.accessToken}`).expect(403);
    });

    it('PUT 403 for non-platform-admin', async () => {
      await request(httpServer(app)).put(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${nonAdmin.accessToken}`).send({ aiSummary: 'x' }).expect(403);
    });

    it('DELETE 403 for non-platform-admin', async () => {
      await request(httpServer(app)).delete(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${nonAdmin.accessToken}`).expect(403);
    });
  });

  describe('happy path', () => {
    it('GET returns one row per ALL_MANIFESTS componentId, no orphans initially', async () => {
      const res = await request(httpServer(app)).get('/admin/component-ai-metadata').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

      const body = jsonBody<ComponentAIMetadataRowDTO[]>(res);
      const orphans = body.filter((r) => r.isOrphan);
      expect(orphans).toHaveLength(0);
      expect(body.length).toBe(ALL_MANIFESTS.length);
    });

    it('PUT sets a value, GET shows summarySource=DB, DELETE reverts to manifest baseline', async () => {
      const put = await request(httpServer(app)).put(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${admin.accessToken}`).send({ aiSummary: 'admin-set-summary' }).expect(200);

      expect(jsonBody<ComponentAIMetadataRowDTO>(put)).toMatchObject({
        componentId: ANY_KNOWN_COMPONENT_ID,
        aiSummary: 'admin-set-summary',
        summarySource: 'DB',
      });

      const get = await request(httpServer(app)).get(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(jsonBody<ComponentAIMetadataRowDTO>(get).summarySource).toBe('DB');

      await request(httpServer(app)).delete(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

      const after = await request(httpServer(app)).get(`/admin/component-ai-metadata/${ANY_KNOWN_COMPONENT_ID}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(['MANIFEST', 'UNSET']).toContain(jsonBody<ComponentAIMetadataRowDTO>(after).summarySource);
    });
  });

  describe('orphan handling', () => {
    it('seeded orphan row appears with isOrphan=true; DELETE removes it', async () => {
      await ds.getRepository(ComponentAIMetadata).save({
        componentId: FAKE_ORPHAN_ID,
        aiSummary: 'orphan-summary',
        aiSystemPromptNotes: null,
      });

      const list = await request(httpServer(app)).get('/admin/component-ai-metadata').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

      const orphan = jsonBody<ComponentAIMetadataRowDTO[]>(list).find((r) => r.componentId === FAKE_ORPHAN_ID);
      expect(orphan).toMatchObject({
        componentId: FAKE_ORPHAN_ID,
        isOrphan: true,
        displayName: null,
      });

      await request(httpServer(app)).delete(`/admin/component-ai-metadata/${FAKE_ORPHAN_ID}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

      const after = await request(httpServer(app)).get('/admin/component-ai-metadata').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(jsonBody<ComponentAIMetadataRowDTO[]>(after).find((r) => r.componentId === FAKE_ORPHAN_ID)).toBeUndefined();
    });
  });

  describe('orphan-creation rejection', () => {
    it('PUT for unknown componentId with no existing DB row returns 404', async () => {
      await request(httpServer(app)).put('/admin/component-ai-metadata/never.exists').set('Authorization', `Bearer ${admin.accessToken}`).send({ aiSummary: 'x' }).expect(404);
    });
  });
});
