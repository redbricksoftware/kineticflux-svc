/**
 * e2e — GET /platform/search
 *
 * Covers:
 *  1. UUID exact match — finds an org by organizationId
 *  2. Email exact match — finds a user by emailOrUserName
 *  3. Free-text trigram match — finds an org by partial name via pg_trgm
 *
 * Auth: PlatformAdminGuard requires both a valid JWT (organizationId: null,
 * PLATFORM_ADMIN permission) AND a matching RoleMembership row in the DB.
 *
 * Notes on schema:
 *  - users.emailOrUserName is the login identifier (not email).
 *  - seedMultiOrg seeds the standard 3-org fixture + a platform admin JWT
 *    + the required platform-level RoleMembership row.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  Organization,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
  RunPriorityTierENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { bootstrapPlatformUser, type BootstrappedUser } from './helpers/authBootstrap';

describe('/platform/search (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  /** Platform admin used for every request in this suite. */
  let platformAdmin: BootstrappedUser;
  /** DB-backed platform-level RoleMembership required by PlatformAdminGuard. */
  let platformMembership: RoleMembership;

  /** Org seeded for UUID and free-text tests. */
  let acmeOrg: Organization;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed the platform admin user (JWT only — no membership row from helper).
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    // PlatformAdminGuard does a DB lookup: create the matching membership row.
    const platformRole = await ds.getRepository(Role).findOneOrFail({
      where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
    });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        organizationId: null,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    // Seed an org with a short distinctive name for trigram matching.
    // The name is kept short (no timestamp suffix in it) so trigram similarity
    // between the search term and the name stays well above the 0.3 threshold.
    // Slug carries the timestamp so the row is unique in the DB across runs.
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgRepo = ds.getRepository(Organization);
    acmeOrg = await orgRepo.save(
      orgRepo.create({
        name: 'Zxqfrob Corp',
        slug: `zxqfrob-${stamp}`,
        isActive: true,
        runsMaxConcurrent: 5,
        runsPriorityTier: RunPriorityTierENUM.DEFAULT,
      }),
    );
  });

  afterAll(async () => {
    // Remove the Acme org first (no FK children seeded for it).
    if (acmeOrg) {
      await ds.getRepository(RoleMembership).delete({ organizationId: acmeOrg.organizationId });
      await ds.getRepository(Organization).delete({ organizationId: acmeOrg.organizationId });
    }

    // Remove platform membership then user.
    if (platformMembership) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    if (platformAdmin) {
      await ds.getRepository(require('@kineticflux/shared-dto').User).delete({ userId: platformAdmin.user.userId });
    }

    await app.close();
  });

  // --------------------------------------------------------------------------
  // UUID exact
  // --------------------------------------------------------------------------

  describe('UUID exact match', () => {
    it('returns interpretedAs=uuid-exact and includes the org in results', async () => {
      const res = await request(app.getHttpServer())
        .get('/platform/search')
        .query({ q: acmeOrg.organizationId })
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);

      expect(res.body.interpretedAs).toBe('uuid-exact');
      expect(
        res.body.results.some(
          (r: { type: string; id: string }) => r.type === 'org' && r.id === acmeOrg.organizationId,
        ),
      ).toBe(true);
    });

    it('401 when no auth header is sent', () =>
      request(app.getHttpServer())
        .get('/platform/search')
        .query({ q: acmeOrg.organizationId })
        .expect(401));
  });

  // --------------------------------------------------------------------------
  // Email exact
  // --------------------------------------------------------------------------

  describe('email exact match', () => {
    it('returns interpretedAs=email and includes a user result', async () => {
      // platformAdmin.user was created by bootstrapPlatformUser; its
      // emailOrUserName is the login identifier.
      const adminEmail = platformAdmin.user.emailOrUserName;
      expect(adminEmail).toBeTruthy();

      const res = await request(app.getHttpServer())
        .get('/platform/search')
        .query({ q: adminEmail })
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);

      expect(res.body.interpretedAs).toBe('email');
      expect(
        res.body.results.some((r: { type: string; id: string }) => r.type === 'user' && r.id === platformAdmin.user.userId),
      ).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // Free-text trigram
  // --------------------------------------------------------------------------

  describe('free-text trigram match', () => {
    it('returns interpretedAs=free-text and finds the seeded org by partial name', async () => {
      // Search for 'Zxqfrob' — a distinctive token that only our seeded org carries.
      // The short query string ensures trigram similarity stays well above the 0.3
      // pg_trgm threshold against the short org name 'Zxqfrob Corp'.
      const res = await request(app.getHttpServer())
        .get('/platform/search')
        .query({ q: 'Zxqfrob' })
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);

      expect(res.body.interpretedAs).toBe('free-text');

      const found = res.body.results.some(
        (r: { type: string; label: string; id: string }) =>
          r.type === 'org' && /zxqfrob/i.test(r.label) && r.id === acmeOrg.organizationId,
      );

      // If the trigram threshold is too strict (no results), surface as a
      // diagnostic failure so the threshold can be tuned (Open Q #3 in spec).
      if (!found) {
        // Log the actual response to aid threshold tuning.
        console.warn(
          '[platform-search e2e] trigram free-text returned no Zxqfrob match. Full response:',
          JSON.stringify(res.body, null, 2),
        );
      }

      expect(found).toBe(true);
    });
  });
});
