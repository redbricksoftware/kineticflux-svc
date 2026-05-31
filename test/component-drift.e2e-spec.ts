import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { type FlowComponentDriftDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';

/**
 * e2e for GET /organizations/:orgId/flows/:flowId/component-drift
 *
 * Covers:
 *  1. 200 — returns FlowComponentDriftDTO (empty drift for up-to-date flow)
 *  2. 403 — caller without FLOW_READ on this org
 *  3. 404 — flow not in caller's org (cross-org isolation)
 */
describe('GET /organizations/:orgId/flows/:flowId/component-drift (e2e)', () => {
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
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    // Seed org A with a flow whose graph uses a component node.
    // http.request is a real component in the registry at v1 — stamping
    // componentVersion: 1 guarantees zero drift (live == stamped).
    orgA = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [
          {
            id: 'v1',
            type: COMPONENT_NODE_TYPE,
            position: { x: 0, y: 0 },
            data: { componentId: 'http.request', componentVersion: 1 },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });

    // Seed org B independently (used for cross-org 403 / 404 tests).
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

  it('200 — returns empty drift for fully up-to-date flow', async () => {
    const flowId = orgA.flow.flowId;
    const orgId = orgA.org.organizationId;

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/component-drift`).set('Authorization', `Bearer ${readerA.accessToken}`).expect(200);

    const body = jsonBody<FlowComponentDriftDTO>(res);
    expect(body.drift).toEqual([]);
    expect(body.flowVersionId).toBeDefined();
    expect(typeof body.computedAt).toBe('string');
  });

  it('403 — caller lacks FLOW_READ on this org', async () => {
    const flowId = orgA.flow.flowId;
    const orgId = orgA.org.organizationId;

    await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/component-drift`).set('Authorization', `Bearer ${nopermsA.accessToken}`).expect(403);
  });

  it('404 — flow belongs to org A but caller presents org B', async () => {
    const flowId = orgA.flow.flowId;
    const orgBId = orgB.org.organizationId;

    // readerB has FLOW_READ on org B but the flow is in org A.
    // The service scopes by organizationId — it will not find the flow.
    await request(httpServer(app)).get(`/organizations/${orgBId}/flows/${flowId}/component-drift`).set('Authorization', `Bearer ${readerB.accessToken}`).expect(404);
  });
});
