import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { httpServer, jsonBody } from '../helpers/http.js';

describe('POST /organizations/:orgId/flows/:flowId/duplicate (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let userEdit: BootstrappedUser;
  let userRead: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    userRead = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await deleteBootstrappedUser(ds, userEdit);
    await deleteBootstrappedUser(ds, userRead);
    await app.close();
  });

  it('creates an enabled, unpublished copy with an incremented name', async () => {
    const orgId = orgA.org.organizationId;

    const sourceRes = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${orgA.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(sourceRes.status).toBe(200);
    const sourceName = jsonBody<{ name: string }>(sourceRes).name;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${orgA.flow.flowId}/duplicate`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(res.status).toBe(201);

    const copy = jsonBody<{ flowId: string; name: string; isActive: boolean; publishedVersionId: string | null; draftVersionId: string | null }>(res);
    expect(copy.flowId).not.toBe(orgA.flow.flowId);
    expect(copy.name).toMatch(/ \(\d+\)$/);
    expect(copy.name).not.toBe(sourceName);
    expect(copy.isActive).toBe(true);
    expect(copy.publishedVersionId).toBeNull();
    expect(copy.draftVersionId).not.toBeNull();
  });

  it('404s when the source flow belongs to another org', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${orgA.org.organizationId}/flows/${orgB.flow.flowId}/duplicate`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(res.status).toBe(404);
  });

  it('403s for a user without FLOW_EDIT', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${orgA.org.organizationId}/flows/${orgA.flow.flowId}/duplicate`).set('Authorization', `Bearer ${userRead.accessToken}`);
    expect(res.status).toBe(403);
  });
});
