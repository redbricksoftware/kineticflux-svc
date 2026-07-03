import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { EdgeKindENUM, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { ReconcileResultDTO } from '@kineticflux/shared-dto/dependency-graph/dependencyGraph.dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';
import { seedFlowWithConnectorInstanceVertex, deleteConnectorInstance, type DependencyGraphFixture } from './dependency-graph.test-helpers.js';

/**
 * I4 — POST /organizations/:orgId/dependency-graph/reconcile self-heals a
 * drifted edge that was deleted out-of-band (simulating a row that was lost
 * due to a bug or direct DB manipulation).
 *
 * Scenario:
 *   1. Seed org + flow whose draft graph references a ConnectorInstance.
 *   2. Publish the flow → edge row is created (poll until present).
 *   3. Raw-SQL DELETE the edge row to simulate drift.
 *   4. Assert edge row is gone via raw SELECT.
 *   5. POST /reconcile (requires ORG_DEPENDENCY_GRAPH_ADMIN).
 *   6. Assert response body: { flowsScanned: 1, edgesAdded: 1, edgesRemoved: 0, driftDetected: true }.
 *   7. Assert edge row is BACK via raw SELECT.
 */
describe('Dependency Graph E2E — reconciler self-heals drifted row (I4)', () => {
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

    // Seed an org with a flow whose draft graph references a ConnectorInstance.
    fixture = await seedFlowWithConnectorInstanceVertex(ds);
    const orgId = fixture.seeded.org.organizationId;

    // Bootstrap an ADMIN user with FLOW_* + both dependency-graph permissions.
    // ORG_DEPENDENCY_GRAPH_ADMIN is required by the /reconcile endpoint (G4).
    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN], RoleENUM.ADMIN);

    // Publish the flow so the sync listener creates the edge row.
    await request(httpServer(app)).post(`/organizations/${orgId}/flows/${fixture.seeded.flow.flowId}/publish`).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    // Poll until the edge row appears (handler fires asynchronously).
    const edgeRepo = ds.getRepository(FlowDependencyEdge);
    for (let i = 0; i < 40; i++) {
      const edges = await edgeRepo.find({
        where: {
          organizationId: orgId,
          sourceId: fixture.seeded.flow.flowId,
          targetId: fixture.connectorInstance.connectorInstanceId,
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
        },
      });
      if (edges.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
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

  it('raw DELETE simulates drift — edge row disappears', async () => {
    const flowId = fixture.seeded.flow.flowId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;

    // Out-of-band DELETE simulates a drifted cache row.
    await ds.query('DELETE FROM flow_dependency_edges WHERE "sourceId" = $1 AND "targetId" = $2', [flowId, connectorInstanceId]);

    // Verify the row is gone.
    const rows = await ds.query<FlowDependencyEdge[]>('SELECT * FROM flow_dependency_edges WHERE "sourceId" = $1 AND "targetId" = $2', [flowId, connectorInstanceId]);
    expect(rows).toHaveLength(0);
  });

  it('POST /reconcile returns driftDetected:true with edgesAdded:1', async () => {
    const orgId = fixture.seeded.org.organizationId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/dependency-graph/reconcile`).set('Authorization', `Bearer ${owner.accessToken}`).send({}).expect(201);

    // The reconciler scanned exactly 1 flow in this isolated org.
    expect(jsonBody<ReconcileResultDTO>(res)).toMatchObject({
      flowsScanned: 1,
      edgesAdded: 1,
      edgesRemoved: 0,
      driftDetected: true,
    });
  });

  it('edge row is restored after /reconcile', async () => {
    const flowId = fixture.seeded.flow.flowId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;

    const rows = await ds.query<FlowDependencyEdge[]>('SELECT * FROM flow_dependency_edges WHERE "sourceId" = $1 AND "targetId" = $2', [flowId, connectorInstanceId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceId).toBe(flowId);
    expect(rows[0].targetId).toBe(connectorInstanceId);
    expect(rows[0].edgeKind).toBe(EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE);
    expect(rows[0].organizationId).toBe(fixture.seeded.org.organizationId);
  });
});
