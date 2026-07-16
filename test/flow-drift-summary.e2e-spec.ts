import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { type OrgFlowDriftSummaryDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';

/**
 * e2e for GET /organizations/:orgId/flow-drift-summary
 *
 * Covers:
 *  1. 200 — returns { items } envelope shape for a reader with FLOW_READ.
 *     (The default seedOrgAndFlow fixture is fully up-to-date, so `items` may
 *     legitimately be empty here — this test asserts the envelope shape, not
 *     drifted contents.)
 *  2. 403 — caller without FLOW_READ on this org.
 *  3. Org isolation — org B's reader never sees org A's flows in the response.
 */
describe('GET /organizations/:orgId/flow-drift-summary (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgA: SeededFixture;
  let orgB: SeededFixture;
  let readerA: BootstrappedUser;
  let nopermsA: BootstrappedUser;
  let readerB: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    orgA = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);

    readerA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
    nopermsA = await bootstrapTestUser(ds, orgA.org.organizationId, jwt, []);
    readerB = await bootstrapTestUser(ds, orgB.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
  });

  afterAll(async () => {
    await deleteBootstrappedUser(ds, readerA);
    await deleteBootstrappedUser(ds, nopermsA);
    await deleteBootstrappedUser(ds, readerB);
    await deleteSeededOrg(ds, orgA.org.organizationId);
    await deleteSeededOrg(ds, orgB.org.organizationId);
    await app.close();
  });

  it('200 returns { items } for a reader', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${readerA.accessToken}`);
    expect(res.status).toBe(200);
    const body = jsonBody<OrgFlowDriftSummaryDTO>(res);
    expect(Array.isArray(body.items)).toBe(true);
  });

  it('403 without FLOW_READ', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${nopermsA.accessToken}`);
    expect(res.status).toBe(403);
  });

  it('scopes to the path org', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgB.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${readerB.accessToken}`);
    expect(res.status).toBe(200);
    const body = jsonBody<OrgFlowDriftSummaryDTO>(res);
    const ids = body.items.map((r) => r.flowId);
    expect(ids).not.toContain(orgA.flow.flowId);
  });
});
