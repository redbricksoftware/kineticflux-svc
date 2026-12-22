import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistModeENUM, AssistOrgConfig, AssistPlatformConfig, AssistProviderENUM, Permission, PermissionENUM, Role, RoleENUM, RoleMembership, RolePermission, SecretRef, User } from '@kineticflux/shared-dto';
import type { AssistOrgConfigViewDTO, AssistPlatformConfigViewDTO } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

/**
 * E2E coverage for the Assist Config endpoints.
 *
 * Covers:
 *  1. PLATFORM_ADMIN: GET /admin/assist-config returns hasApiKey: false on first read
 *  2. PLATFORM_ADMIN: PATCH /admin/assist-config sets provider/modelId/apiKey; second GET shows hasApiKey: true
 *  3. PLATFORM_ADMIN: rotate (PATCH with new apiKey) — hasApiKey stays true; vaultPath reused (verified via mock.write call count)
 *  4. Org OWNER: PLATFORM_KEY → ORG_KEY transition then ORG_KEY → DISABLED
 *  5. Org OWNER: 403 on DISABLED → ORG_KEY and DISABLED → PLATFORM_KEY (upward blocked)
 *  6. PLATFORM_ADMIN: succeeds at DISABLED → PLATFORM_KEY (upward allowed)
 *  7. Org OWNER of org A gets 403 reading org B's assist-config (PermissionsRESTGuard rejects before service)
 *  8. Org MEMBER gets 403 reading own org's assist-config (lacks ASSIST_ORG_CONFIGURE)
 *  9. Org OWNER gets 400 when sending apiKey with mode: DISABLED
 */

// ─── Platform-admin bootstrapper ────────────────────────────────────────────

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
      emailOrUserName: `e2e-assist-platform-${stamp}@e2e.test`,
      name: `e2e-assist-platform-${stamp}`,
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

  const platformPerms = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE].filter((p) => {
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

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Assist Config (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let vaultMock: { write: jest.Mock; read: jest.Mock; delete: jest.Mock; kvCurrentVersion: jest.Mock; kvDeleteMetadata: jest.Mock; writePolicy: jest.Mock };

  // Platform-level actor
  let platformAdmin: PlatformAdminUser;

  // Org A actors
  let orgAId: string;
  let ownerA: BootstrappedUser;
  let memberA: BootstrappedUser;

  // Org B actor (for cross-org leak test)
  let orgBId: string;
  let ownerB: BootstrappedUser;

  beforeAll(async () => {
    vaultMock = {
      write: jest.fn().mockResolvedValue(undefined),
      read: jest.fn().mockResolvedValue('fake-api-key-value'),
      delete: jest.fn().mockResolvedValue(undefined),
      kvCurrentVersion: jest.fn().mockResolvedValue(1),
      kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
      // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
      writePolicy: jest.fn().mockResolvedValue(undefined),
    };

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(vaultMock)
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed two orgs — default assistMode is PLATFORM_KEY
    const fixtureA = await seedOrgAndFlow(ds);
    const fixtureB = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;
    orgBId = fixtureB.org.organizationId;

    platformAdmin = await bootstrapPlatformAdmin(ds, jwt);

    ownerA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.ASSIST_ORG_CONFIGURE], RoleENUM.OWNER);
    // MEMBER role does not get ASSIST_ORG_CONFIGURE
    memberA = await bootstrapTestUser(ds, orgAId, jwt, [], RoleENUM.MEMBER);
    ownerB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.ASSIST_ORG_CONFIGURE], RoleENUM.OWNER);
  }, 60_000);

  afterAll(async () => {
    // Clean up assist config rows to not pollute other tests if shared DB
    await ds.getRepository(AssistOrgConfig).delete({ organizationId: orgAId });
    await ds.getRepository(AssistOrgConfig).delete({ organizationId: orgBId });
    await ds.getRepository(AssistPlatformConfig).createQueryBuilder().delete().execute();
    // Clean up secret refs created for org key tests
    await ds.getRepository(SecretRef).delete({ organizationId: orgAId });
    await ds.getRepository(SecretRef).delete({ organizationId: orgBId });

    await deleteBootstrappedUser(ds, ownerA);
    await deleteBootstrappedUser(ds, memberA);
    await deleteBootstrappedUser(ds, ownerB);
    await deletePlatformAdmin(ds, platformAdmin);
    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await app.close();
  });

  beforeEach(() => {
    vaultMock.write.mockClear();
    vaultMock.read.mockClear();
    vaultMock.delete.mockClear();
    vaultMock.writePolicy.mockClear();
  });

  // ─── 1. GET /admin/assist-config: hasApiKey false on first read ─────────────

  describe('GET /admin/assist-config', () => {
    it('returns 200 with hasApiKey: false when no platform config exists yet', async () => {
      const res = await request(httpServer(app)).get('/admin/assist-config').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<AssistPlatformConfigViewDTO>(res);
      expect(body.hasApiKey).toBe(false);
      expect(body.provider).toBeNull();
      expect(body.modelId).toBeNull();
    });
  });

  // ─── 2. PATCH /admin/assist-config: sets config; second GET shows hasApiKey true ─

  describe('PATCH /admin/assist-config (initial setup)', () => {
    it('returns 200 and subsequent GET shows hasApiKey: true', async () => {
      const patchRes = await request(httpServer(app))
        .patch('/admin/assist-config')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'claude-sonnet-5-6',
          apiKey: 'sk-ant-e2e-initial',
        })
        .expect(200);

      const patchBody = jsonBody<AssistPlatformConfigViewDTO>(patchRes);
      expect(patchBody.hasApiKey).toBe(true);
      expect(patchBody.provider).toBe(AssistProviderENUM.ANTHROPIC);
      expect(patchBody.modelId).toBe('claude-sonnet-5-6');

      // vault.write should have been called once to store the key
      expect(vaultMock.write).toHaveBeenCalledTimes(1);

      const getRes = await request(httpServer(app)).get('/admin/assist-config').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      expect(jsonBody<AssistPlatformConfigViewDTO>(getRes).hasApiKey).toBe(true);
    });
  });

  // ─── 3. Key rotation reuses same vaultPath ──────────────────────────────────

  describe('PATCH /admin/assist-config (key rotation)', () => {
    it('rotates apiKey and still shows hasApiKey: true; vault.write reuses existing path', async () => {
      // Capture the vault path that was set by the previous describe block.
      // beforeEach() clears vaultMock between tests, so read it from the DB
      // row instead of from the mock's earlier calls.
      const dbBefore = await ds.getRepository(AssistPlatformConfig).findOne({ where: {} });
      const firstWritePath: string = dbBefore!.apiKeyVaultPath!;

      vaultMock.write.mockClear();

      const rotateRes = await request(httpServer(app)).patch('/admin/assist-config').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ apiKey: 'sk-ant-e2e-rotated' }).expect(200);

      expect(jsonBody<AssistPlatformConfigViewDTO>(rotateRes).hasApiKey).toBe(true);

      // vault.write called exactly once for the rotation
      expect(vaultMock.write).toHaveBeenCalledTimes(1);

      // The path must be the same vault path (rotation, not a new secret)
      const firstCallArgs = vaultMock.write.mock.calls[0] as [string, ...unknown[]] | undefined;
      const rotationPath = firstCallArgs?.[0];
      expect(rotationPath).toBe(firstWritePath);

      // Confirm DB also has the same apiKeyVaultPath
      const dbRow = await ds.getRepository(AssistPlatformConfig).findOne({ where: {} });
      expect(dbRow).not.toBeNull();
      expect(dbRow!.apiKeyVaultPath).toBe(firstWritePath);
    });
  });

  // ─── 4. Org OWNER: PLATFORM_KEY → ORG_KEY → DISABLED ───────────────────────

  describe('Org OWNER mode transitions (downward)', () => {
    it('PLATFORM_KEY → ORG_KEY: mode transition succeeds (200)', async () => {
      const res = await request(httpServer(app))
        .patch(`/organizations/${orgAId}/assist-config`)
        .set('Authorization', `Bearer ${ownerA.accessToken}`)
        .send({ mode: AssistModeENUM.ORG_KEY, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6', apiKey: 'sk-ant-org-a' })
        .expect(200);

      const body = jsonBody<AssistOrgConfigViewDTO>(res);
      expect(body.mode).toBe(AssistModeENUM.ORG_KEY);
      expect(body.hasApiKey).toBe(true);
    });

    it('can update provider/modelId/apiKey while already in ORG_KEY mode (200)', async () => {
      const res = await request(httpServer(app))
        .patch(`/organizations/${orgAId}/assist-config`)
        .set('Authorization', `Bearer ${ownerA.accessToken}`)
        .send({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-ant-org-a-v2' })
        .expect(200);

      const body = jsonBody<AssistOrgConfigViewDTO>(res);
      expect(body.mode).toBe(AssistModeENUM.ORG_KEY);
      expect(body.modelId).toBe('claude-opus-5-6');
    });

    it('ORG_KEY → DISABLED: downward transition succeeds (200)', async () => {
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/assist-config`).set('Authorization', `Bearer ${ownerA.accessToken}`).send({ mode: AssistModeENUM.DISABLED }).expect(200);

      expect(jsonBody<AssistOrgConfigViewDTO>(res).mode).toBe(AssistModeENUM.DISABLED);
    });
  });

  // ─── 5. Org OWNER: upward transitions blocked (403) ─────────────────────────

  describe('Org OWNER upward transition guard', () => {
    // At this point orgA is in DISABLED mode (from test 4).

    it('DISABLED → ORG_KEY returns 403 for org OWNER', async () => {
      await request(httpServer(app)).patch(`/organizations/${orgAId}/assist-config`).set('Authorization', `Bearer ${ownerA.accessToken}`).send({ mode: AssistModeENUM.ORG_KEY }).expect(403);
    });

    it('DISABLED → PLATFORM_KEY returns 403 for org OWNER', async () => {
      await request(httpServer(app)).patch(`/organizations/${orgAId}/assist-config`).set('Authorization', `Bearer ${ownerA.accessToken}`).send({ mode: AssistModeENUM.PLATFORM_KEY }).expect(403);
    });
  });

  // ─── 6. PLATFORM_ADMIN: upward transition succeeds ──────────────────────────

  describe('PLATFORM_ADMIN upward transition', () => {
    // orgA is DISABLED. Platform admin carries ASSIST_PLATFORM_CONFIGURE which
    // bypasses the upward-transition guard.

    it('DISABLED → PLATFORM_KEY succeeds for PLATFORM_ADMIN (200)', async () => {
      // Platform admin needs org-scoped token entry to pass PermissionsRESTGuard
      // (guard filters by organizationId === null OR === orgId). The platform
      // admin token has organizationId: null so it applies globally.
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/assist-config`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ mode: AssistModeENUM.PLATFORM_KEY }).expect(200);

      expect(jsonBody<AssistOrgConfigViewDTO>(res).mode).toBe(AssistModeENUM.PLATFORM_KEY);
    });
  });

  // ─── 7. Cross-org leak guard: org A owner gets 404 on org B's config ─────────

  describe('cross-org isolation', () => {
    it('org A owner gets 403 reading org B assist-config (PermissionsRESTGuard rejects before service)', async () => {
      // PermissionsRESTGuard filters userPermissions to entries where
      // organizationId === null || === orgIdFromPath. Org A owner's perms
      // are scoped to orgA, so against orgB's path the effective set is
      // empty → guard returns 403 before the service can inspect the row.
      await request(httpServer(app)).get(`/organizations/${orgBId}/assist-config`).set('Authorization', `Bearer ${ownerA.accessToken}`).expect(403);
    });
  });

  // ─── 8. Org MEMBER gets 403 (lacks ASSIST_ORG_CONFIGURE) ────────────────────

  describe('permission gating', () => {
    it('org MEMBER gets 403 reading own org assist-config', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/assist-config`).set('Authorization', `Bearer ${memberA.accessToken}`).expect(403);
    });
  });

  // ─── 9. 400 when apiKey sent with mode: DISABLED ─────────────────────────────

  describe('DTO validation: apiKey rejected when mode is not ORG_KEY', () => {
    it('returns 400 when apiKey sent alongside mode: DISABLED', async () => {
      // First ensure orgB is in PLATFORM_KEY (its default) so ownerB can PATCH
      const res = await request(httpServer(app)).patch(`/organizations/${orgBId}/assist-config`).set('Authorization', `Bearer ${ownerB.accessToken}`).send({ mode: AssistModeENUM.DISABLED, apiKey: 'should-be-rejected' }).expect(400);

      expect(jsonBody<{ message: string }>(res).message).toContain('provider/modelId/apiKey only accepted when target mode is ORG_KEY');
    });
  });
});
