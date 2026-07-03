import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { EdgeKindENUM, Flow, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { EdgesWithNamesDTO } from '@kineticflux/shared-dto/dependency-graph/dependencyGraph.dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';
import { seedFlowWithConnectorInstanceVertex, deleteConnectorInstance, type DependencyGraphFixture } from './dependency-graph.test-helpers.js';

/**
 * I2 — Updating a flow's draft to remove the connector-instance vertex and
 * re-publishing removes the corresponding flow_dependency_edges row.
 *
 * Scenario:
 *   1. Seed org + flow whose draft references a ConnectorInstance (same as I1).
 *   2. Publish → edge row is created (poll until present).
 *   3. PATCH /organizations/:orgId/flows/:flowId to replace draft graph with an
 *      empty graph (no connector-instance vertex).
 *   4. Publish again → DependencyGraphSyncService.onFlowPublished fires and
 *      should delete the now-stale edge row.
 *   5. Poll until edge is gone, then verify via GET /dependency-graph/inbound
 *      returns zero rows.
 *
 * Async note: EventEmitter2 (without promisify:true) fires @OnEvent handlers
 * asynchronously. We poll with 50 ms intervals (max 2 s) for both "edge appears"
 * and "edge disappears" assertions.
 */
describe('Dependency Graph E2E — removing reference deletes edge (I2)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: DependencyGraphFixture;
  let owner: BootstrappedUser;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    fixture = await seedFlowWithConnectorInstanceVertex(ds);
    const orgId = fixture.seeded.org.organizationId;

    // Bootstrap an ADMIN user so we have FLOW_EDIT + FLOW_PUBLISH +
    // ORG_DEPENDENCY_GRAPH_READ (needed for the inbound query assertion).
    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    // FK-safe cleanup order:
    //   1. ConnectorInstance (ON DELETE NO ACTION on orgId — must precede org).
    //   2. deleteSeededOrg — cascades flow_dependency_edges (ON DELETE CASCADE on orgId).
    //   3. bootstrapped user.
    await deleteConnectorInstance(ds, fixture.connectorInstance);
    await deleteSeededOrg(ds, fixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, owner);
    await app.close();
  });

  it('removes the flow_dependency_edges row after re-publishing with the vertex stripped', async () => {
    const orgId = fixture.seeded.org.organizationId;
    const flowId = fixture.seeded.flow.flowId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;
    const edgeRepo = ds.getRepository(FlowDependencyEdge);

    // ── Publish #1 ──────────────────────────────────────────────────────────
    const publish1Res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/publish`).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    const publish1Body = jsonBody<Flow>(publish1Res);
    expect(publish1Body.flowId).toBe(flowId);
    expect(publish1Body.publishedVersionId).toBeDefined();

    // Poll until the edge row appears (handler fires asynchronously).
    let edges: FlowDependencyEdge[] = [];
    for (let i = 0; i < 40; i++) {
      edges = await edgeRepo.find({
        where: {
          organizationId: orgId,
          sourceId: flowId,
          targetId: connectorInstanceId,
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
        },
      });
      if (edges.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(edges).toHaveLength(1);

    // ── PATCH draft: replace graph with an empty graph (no connector vertex) ─
    //
    // PATCH /organizations/:orgId/flows/:flowId writes the new `data` as the
    // working draft. The DependencyGraphSyncService listens for flow.draft.updated
    // but intentionally skips re-sync when publishedVersionId is set (the spec
    // says edges only update on publish). So the edge should still exist here.
    const emptyGraph = {
      nodes: [],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await request(httpServer(app)).patch(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${owner.accessToken}`).send({ data: emptyGraph }).expect(200);

    // Edge should still be present at this point (draft update does not sync).
    const edgesAfterPatch = await edgeRepo.find({
      where: {
        organizationId: orgId,
        sourceId: flowId,
        targetId: connectorInstanceId,
      },
    });
    expect(edgesAfterPatch).toHaveLength(1);

    // ── Publish #2 ──────────────────────────────────────────────────────────
    const publish2Res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/publish`).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    expect(jsonBody<Flow>(publish2Res).publishedVersionId).toBeDefined();

    // Poll until the edge row disappears.
    let remaining: FlowDependencyEdge[] = [];
    for (let i = 0; i < 40; i++) {
      remaining = await edgeRepo.find({
        where: {
          organizationId: orgId,
          sourceId: flowId,
          targetId: connectorInstanceId,
        },
      });
      if (remaining.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(remaining).toHaveLength(0);
  });

  it('GET /dependency-graph/inbound returns zero rows after the edge is removed', async () => {
    const orgId = fixture.seeded.org.organizationId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/dependency-graph/inbound`).query({ targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: connectorInstanceId }).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    const body = jsonBody<EdgesWithNamesDTO>(res);
    expect(body).toHaveProperty('edges');
    expect(body).toHaveProperty('nodeNames');
    expect(body.edges).toHaveLength(0);
  });
});
