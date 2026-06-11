/**
 * Platform audit log e2e — externalOrgId PATCH writes + reads back
 *
 * Covers:
 *  1. PATCH /organizations/:orgId with externalOrgId writes a
 *     platform_audit_logs row with action 'platform.externalOrgId.updated'.
 *  2. A second PATCH with the SAME externalOrgId (no change) is a no-op —
 *     no new audit row is written.
 *  3. GET /platform/audit-log?targetOrgId=<id> returns the entry from step 1.
 *
 * Notes:
 *  - PlatformAdminGuard does a DB lookup for a platform-level RoleMembership
 *    (organizationId IS NULL). We must create that row for the test user.
 *  - The PATCH route uses @RequirePermissions(ORGANIZATION_UPDATE), so our
 *    platform-admin JWT must also carry ORGANIZATION_UPDATE.
 *  - The GET route uses @RequirePermissions(PLATFORM_ADMIN) + PlatformAdminGuard,
 *    so the same JWT with both perms + the DB membership satisfies both.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Platform audit log (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let seeded: SeededMultiOrg;
  /** Platform admin user carrying both PLATFORM_ADMIN + ORGANIZATION_UPDATE. */
  let platformAdminWithOrgUpdate: BootstrappedUser;
  /** The platform-level RoleMembership row required by PlatformAdminGuard. */
  let platformMembership: RoleMembership;
  let targetOrgId: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed the standard multi-org fixture (3 orgs, platform admin user, etc.).
    seeded = await seedMultiOrg(ds, jwt);

    // We target the first seeded org for all audit assertions.
    targetOrgId = seeded.orgs[0].organizationId;

    // Mint a FRESH platform-admin user who carries BOTH perms:
    //   - PLATFORM_ADMIN  → satisfies PermissionsRESTGuard on /platform/audit-log
    //   - ORGANIZATION_UPDATE → satisfies PermissionsRESTGuard on PATCH /organizations/:id
    platformAdminWithOrgUpdate = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.ORGANIZATION_UPDATE]);

    // PlatformAdminGuard does a DB lookup — create the required platform-level
    // RoleMembership (organizationId: null) so the guard passes.
    const platformRole = await ds.getRepository(Role).findOneOrFail({
      where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
    });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdminWithOrgUpdate.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
  });

  afterAll(async () => {
    // Remove our extra platform membership + user first (before seedMultiOrg cleanup).
    await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    await ds.getRepository(User).delete({ userId: platformAdminWithOrgUpdate.user.userId });

    // Clean up any audit log rows for the target org so we don't leave orphans.
    await ds.query(`DELETE FROM platform_audit_logs WHERE "targetOrgId" = $1`, [targetOrgId]);

    // Teardown the multi-org seed fixture.
    await seeded.cleanup();

    await app.close();
  });

  describe('PATCH /organizations/:orgId — externalOrgId audit entry', () => {
    it('writes platform_audit_logs rows when externalOrgId changes (null → value)', async () => {
      const countBefore = await ds.query<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM platform_audit_logs WHERE "targetOrgId" = $1`, [targetOrgId]);

      await request(httpServer(app)).patch(`/organizations/${targetOrgId}`).set('Authorization', `Bearer ${platformAdminWithOrgUpdate.accessToken}`).send({ externalOrgId: 'ACME-001' }).expect(200);

      // The PATCH writes TWO audit rows:
      //  1. 'organization.updated' — the general org-field mutation log
      //  2. 'platform.externalOrgId.updated' — the dedicated platform audit for this sensitive field
      const rowsAfter = await ds.query<{ action: string; metadata: unknown; targetResourceType: string; targetOrgId: string }[]>(`SELECT * FROM platform_audit_logs WHERE "targetOrgId" = $1 ORDER BY "createdAt" DESC`, [targetOrgId]);

      expect(rowsAfter.length).toBe(countBefore[0].n + 2);

      // Verify the dedicated externalOrgId audit row exists.
      const externalOrgIdRow = rowsAfter.find((r) => r.action === 'platform.externalOrgId.updated');
      expect(externalOrgIdRow).toBeDefined();
      expect(externalOrgIdRow!.metadata).toMatchObject({ from: null, to: 'ACME-001' });
      expect(externalOrgIdRow!.targetResourceType).toBe('organization');
      expect(externalOrgIdRow!.targetOrgId).toBe(targetOrgId);

      // Verify the general org-update audit row also exists.
      const orgUpdatedRow = rowsAfter.find((r) => r.action === 'organization.updated');
      expect(orgUpdatedRow).toBeDefined();
    });

    it('writes only the general organization.updated row (not platform.externalOrgId.updated) when PATCH sends the same externalOrgId', async () => {
      // Previous test set externalOrgId to 'ACME-001'. Sending it again must
      // NOT produce a new 'platform.externalOrgId.updated' row (value unchanged),
      // but DOES produce a new 'organization.updated' row (the general mutation log).
      const countBefore = await ds.query<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM platform_audit_logs WHERE "targetOrgId" = $1`, [targetOrgId]);
      const externalOrgIdRowsBefore = await ds.query<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM platform_audit_logs WHERE "targetOrgId" = $1 AND action = 'platform.externalOrgId.updated'`, [targetOrgId]);

      await request(httpServer(app)).patch(`/organizations/${targetOrgId}`).set('Authorization', `Bearer ${platformAdminWithOrgUpdate.accessToken}`).send({ externalOrgId: 'ACME-001' }).expect(200);

      const countAfter = await ds.query<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM platform_audit_logs WHERE "targetOrgId" = $1`, [targetOrgId]);
      const externalOrgIdRowsAfter = await ds.query<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM platform_audit_logs WHERE "targetOrgId" = $1 AND action = 'platform.externalOrgId.updated'`, [targetOrgId]);

      // General org audit row is always written (1 new row total).
      expect(countAfter[0].n).toBe(countBefore[0].n + 1);
      // The dedicated externalOrgId audit row is NOT added (value unchanged).
      expect(externalOrgIdRowsAfter[0].n).toBe(externalOrgIdRowsBefore[0].n);
    });
  });

  describe('GET /platform/audit-log — read back the entry', () => {
    it('returns the externalOrgId.updated entry when filtered by targetOrgId', async () => {
      const res = await request(httpServer(app)).get('/platform/audit-log').query({ targetOrgId }).set('Authorization', `Bearer ${platformAdminWithOrgUpdate.accessToken}`).expect(200);

      const body = jsonBody<{ items: { action: string; targetOrgId: string; metadata: unknown }[] }>(res);
      expect(body.items).toBeDefined();
      expect(body.items.length).toBeGreaterThan(0);

      // The PATCH wrote both 'organization.updated' and 'platform.externalOrgId.updated'.
      // Find the dedicated platform audit row in the result set (don't assume it's first —
      // both rows share the same createdAt within the same transaction).
      const entry = body.items.find((i) => i.action === 'platform.externalOrgId.updated');
      expect(entry).toBeDefined();
      expect(entry!.targetOrgId).toBe(targetOrgId);
      expect(entry!.metadata).toMatchObject({ to: 'ACME-001' });
    });

    it('returns a nextCursor field (envelope shape)', async () => {
      const res = await request(httpServer(app)).get('/platform/audit-log').query({ targetOrgId }).set('Authorization', `Bearer ${platformAdminWithOrgUpdate.accessToken}`).expect(200);

      // nextCursor is null when no more pages; either null or a string is valid.
      expect('nextCursor' in jsonBody<{ nextCursor?: unknown }>(res)).toBe(true);
    });
  });
});
