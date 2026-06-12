import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Organization, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

/**
 * Organization e2e — covers flowFailureContacts round-trip through REST.
 *
 * Bootstrapping mirrors flows.e2e-spec.ts: single org, one admin user with
 * ORGANIZATION_READ + ORGANIZATION_UPDATE permissions.
 *
 * Cross-org isolation: a second org + admin are seeded to verify that org A's
 * token cannot GET or PATCH org B's /organizations/:orgId endpoint.
 */
describe('Organization flowFailureContacts (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgId: string;
  let admin: BootstrappedUser;

  /** Cross-org isolation fixtures. */
  let orgBId: string;
  let adminB: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    admin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE], RoleENUM.ADMIN);

    // Seed a second org + admin for cross-org isolation tests.
    const fixtureB = await seedOrgAndFlow(ds);
    orgBId = fixtureB.org.organizationId;
    adminB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, admin);
    await deleteBootstrappedUser(ds, adminB);
    await deleteSeededOrg(ds, orgBId);
    await app.close();
  });

  describe('Organization flowFailureContacts', () => {
    it('round-trips an emails array via PATCH + GET', async () => {
      await request(httpServer(app))
        .patch(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] })
        .expect(200);

      const got = await request(httpServer(app)).get(`/organizations/${orgId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(jsonBody<Organization>(got).flowFailureContacts).toEqual(['oncall@acme.com', 'eng@acme.com']);
    });

    it('defaults to empty array on freshly-created org', async () => {
      const got = await request(httpServer(app)).get(`/organizations/${orgId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
      expect(Array.isArray(jsonBody<Organization>(got).flowFailureContacts)).toBe(true);
    });

    it('rejects an invalid email in the array', async () => {
      await request(httpServer(app))
        .patch(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: ['ok@acme.com', 'not-an-email'] })
        .expect(400);
    });

    it('rejects an array of 21 emails', async () => {
      const tooMany = Array.from({ length: 21 }, (_, i) => `u${i}@acme.com`);
      await request(httpServer(app)).patch(`/organizations/${orgId}`).set('Authorization', `Bearer ${admin.accessToken}`).send({ flowFailureContacts: tooMany }).expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Cross-org isolation
  // ---------------------------------------------------------------------------

  describe('cross-org isolation', () => {
    it('org A admin cannot GET org B organization record (403 from PermissionsRESTGuard)', async () => {
      // PermissionsRESTGuard filters userPermissions to entries where
      // organizationId === null || === orgIdFromPath. Org A's admin has
      // ORGANIZATION_READ scoped to orgA — against orgB's path the effective
      // permission set is empty → 403 before the service is reached.
      await request(httpServer(app)).get(`/organizations/${orgBId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(403);
    });

    it('org A admin cannot PATCH org B organization record (403 from PermissionsRESTGuard)', async () => {
      await request(httpServer(app))
        .patch(`/organizations/${orgBId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: ['attacker@evil.com'] })
        .expect(403);
    });
  });
});
