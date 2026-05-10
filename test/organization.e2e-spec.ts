import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';

/**
 * Organization e2e — covers flowFailureContacts round-trip through REST.
 *
 * Bootstrapping mirrors flows.e2e-spec.ts: single org, one admin user with
 * ORGANIZATION_READ + ORGANIZATION_UPDATE permissions.
 */
describe('Organization flowFailureContacts (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgId: string;
  let admin: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    admin = await bootstrapTestUser(
      ds,
      orgId,
      jwt,
      [PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE],
      RoleENUM.ADMIN,
    );
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, admin);
    await app.close();
  });

  describe('Organization flowFailureContacts', () => {
    it('round-trips an emails array via PATCH + GET', async () => {
      await request(app.getHttpServer())
        .patch(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: ['oncall@acme.com', 'eng@acme.com'] })
        .expect(200);

      const got = await request(app.getHttpServer())
        .get(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);
      expect(got.body.flowFailureContacts).toEqual(['oncall@acme.com', 'eng@acme.com']);
    });

    it('defaults to empty array on freshly-created org', async () => {
      const got = await request(app.getHttpServer())
        .get(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);
      expect(Array.isArray(got.body.flowFailureContacts)).toBe(true);
    });

    it('rejects an invalid email in the array', async () => {
      await request(app.getHttpServer())
        .patch(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: ['ok@acme.com', 'not-an-email'] })
        .expect(400);
    });

    it('rejects an array of 21 emails', async () => {
      const tooMany = Array.from({ length: 21 }, (_, i) => `u${i}@acme.com`);
      await request(app.getHttpServer())
        .patch(`/organizations/${orgId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ flowFailureContacts: tooMany })
        .expect(400);
    });
  });
});
