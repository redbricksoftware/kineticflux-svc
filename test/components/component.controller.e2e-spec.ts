import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { ALL_MANIFESTS } from '@integrationbuilder/runner';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { AppModule } from '../../src/app.module';
import {
  bootstrapTestUser,
  deleteBootstrappedUser,
  type BootstrappedUser,
} from '../helpers/authBootstrap';
import {
  seedOrgAndFlow,
  deleteSeededOrg,
  type SeededFixture,
} from '../helpers/seedFixtures';

describe('GET /organizations/:orgId/components (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let userReadA: BootstrappedUser;
  let userReadB: BootstrappedUser;
  let userNone: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    userReadA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [
      PermissionENUM.FLOW_READ,
    ]);
    userReadB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [
      PermissionENUM.FLOW_READ,
    ]);
    userNone = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, []);
  });

  afterAll(async () => {
    await deleteBootstrappedUser(ds, userReadA);
    await deleteBootstrappedUser(ds, userReadB);
    await deleteBootstrappedUser(ds, userNone);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  it('401 without auth', async () => {
    await request(app.getHttpServer())
      .get(`/organizations/${orgA.org.organizationId}/components`)
      .expect(401);
  });

  it('403 with auth but missing FLOW_READ', async () => {
    await request(app.getHttpServer())
      .get(`/organizations/${orgA.org.organizationId}/components`)
      .set('Authorization', `Bearer ${userNone.accessToken}`)
      .expect(403);
  });

  it('200 with FLOW_READ — returns ALL_MANIFESTS shape with cache header', async () => {
    const res = await request(app.getHttpServer())
      .get(`/organizations/${orgA.org.organizationId}/components`)
      .set('Authorization', `Bearer ${userReadA.accessToken}`)
      .expect(200);

    expect(res.body).toHaveLength(ALL_MANIFESTS.length);
    expect(res.body[0]).toEqual(
      expect.objectContaining({
        componentId: expect.any(String),
        vendor: expect.any(String),
        category: expect.any(String),
        inputs: expect.any(Array),
        outputs: expect.any(Array),
      }),
    );
    expect(res.headers['cache-control']).toBe('private, max-age=300');
  });

  it('returns identical body across two different orgs', async () => {
    const r1 = await request(app.getHttpServer())
      .get(`/organizations/${orgA.org.organizationId}/components`)
      .set('Authorization', `Bearer ${userReadA.accessToken}`)
      .expect(200);
    const r2 = await request(app.getHttpServer())
      .get(`/organizations/${orgB.org.organizationId}/components`)
      .set('Authorization', `Bearer ${userReadB.accessToken}`)
      .expect(200);
    expect(r1.body).toEqual(r2.body);
  });
});
