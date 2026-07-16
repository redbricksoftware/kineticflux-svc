import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from './helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { type OrgFlowDriftSummaryDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';

/**
 * e2e for GET /organizations/:orgId/flow-drift-summary
 *
 * Covers:
 *  1. 200 — returns { items } envelope shape for a reader with FLOW_READ,
 *     including a genuine drifted row for org A.
 *  2. 403 — caller without FLOW_READ on this org.
 *  3. Org isolation — org A's own summary DOES contain its drifted flow
 *     (guard, proving the row genuinely exists), but org B's reader never
 *     sees it.
 *
 * Org A's fixture stamps a REAL registered component (core.delay, currently
 * v2 with a breaking changelog entry at v2 — see
 * runner/src/components/delay/delay.component.ts) at componentVersion: 1, one
 * version behind live. This mirrors component-drift.e2e-spec.ts's seeding
 * approach. The default seedOrgAndFlow fixture stamps componentId: 'echo',
 * which is NOT in the registered manifest set — walkDrift skips unknown
 * componentIds entirely (`if (!live) continue`), so that fixture can never
 * produce a non-empty summary row and would make the org-isolation
 * assertion below pass vacuously even if the service's organizationId filter
 * were removed.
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

    orgA = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [
          {
            id: 'v1',
            type: COMPONENT_NODE_TYPE,
            position: { x: 0, y: 0 },
            data: { componentId: 'core.delay', componentVersion: 1 },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    // Org B stays on the default (drift-free) fixture — used for the 403 /
    // isolation checks.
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

  it('200 returns { items } for a reader, including org A\'s genuine drifted row', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${readerA.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=0');
    const body = jsonBody<OrgFlowDriftSummaryDTO>(res);
    expect(Array.isArray(body.items)).toBe(true);
    const row = body.items.find((r) => r.flowId === orgA.flow.flowId);
    expect(row).toBeDefined();
    // core.delay: stamped v1, live v2, one breaking changelog entry at v2.
    // seedOrgAndFlow points both publishedVersionId and draftVersionId at the
    // same seeded v1 FlowVersion, so both arms report the same drift count.
    expect(row?.draftCount).toBe(1);
    expect(row?.publishedCount).toBe(1);
    expect(row?.publishedBreaking).toBe(true);
  });

  it('403 without FLOW_READ', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${nopermsA.accessToken}`);
    expect(res.status).toBe(403);
  });

  it('scopes to the path org', async () => {
    // Guard: prove org A's own summary actually contains its drifted flow —
    // otherwise the isolation assertion below would pass vacuously even if
    // the service's organizationId filter were deleted (see suite header).
    const guardRes = await request(httpServer(app)).get(`/organizations/${orgA.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${readerA.accessToken}`);
    expect(guardRes.status).toBe(200);
    const guardBody = jsonBody<OrgFlowDriftSummaryDTO>(guardRes);
    expect(guardBody.items.map((r) => r.flowId)).toContain(orgA.flow.flowId);

    const res = await request(httpServer(app)).get(`/organizations/${orgB.org.organizationId}/flow-drift-summary`).set('Authorization', `Bearer ${readerB.accessToken}`);
    expect(res.status).toBe(200);
    const body = jsonBody<OrgFlowDriftSummaryDTO>(res);
    const ids = body.items.map((r) => r.flowId);
    expect(ids).not.toContain(orgA.flow.flowId);
  });
});
