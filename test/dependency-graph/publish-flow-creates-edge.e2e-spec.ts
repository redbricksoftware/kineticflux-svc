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
 * I1 — Publishing a flow triggers the dependency-graph sync listener and
 * creates a flow_dependency_edges row pointing from the flow to the connector
 * instance referenced in the graph.
 *
 * Covers:
 *   - POST /organizations/:orgId/flows/:flowId/publish creates the edge row.
 *   - GET /organizations/:orgId/dependency-graph/inbound returns the edge.
 *
 * Async note: EventEmitter2 (configured without promisify:true) calls @OnEvent
 * handlers but does NOT await them. The DependencyGraphSyncService.onFlowPublished
 * handler starts after the HTTP response is returned, so we poll the DB until
 * the edge row appears (max 2 seconds).
 */
describe('Dependency Graph E2E — publish flow creates edge (I1)', () => {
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

    // Bootstrap a user with ADMIN role — grants FLOW_PUBLISH + FLOW_EDIT +
    // FLOW_READ + ORG_DEPENDENCY_GRAPH_READ (per the AddDependencyGraphPermissionEnums
    // migration which links both permissions to OWNER and ADMIN roles).
    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    // Clean up in FK-safe order:
    //   1. ConnectorInstance (org FK is ON DELETE NO ACTION — must go before org).
    //   2. deleteSeededOrg — cascades flow_dependency_edges (ON DELETE CASCADE on orgId).
    //   3. bootstrapped user.
    await deleteConnectorInstance(ds, fixture.connectorInstance);
    await deleteSeededOrg(ds, fixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, owner);
    await app.close();
  });

  it('POST /publish creates a flow_dependency_edges row for the connector instance', async () => {
    const orgId = fixture.seeded.org.organizationId;
    const flowId = fixture.seeded.flow.flowId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;

    const publishRes = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/publish`).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    const publishBody = jsonBody<Flow>(publishRes);
    expect(publishBody.flowId).toBe(flowId);
    expect(publishBody.publishedVersionId).toBeDefined();

    // Poll for the edge row: the @OnEvent handler fires asynchronously after
    // the HTTP response, so up to ~2 seconds of polling is needed.
    const edgeRepo = ds.getRepository(FlowDependencyEdge);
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
    expect(edges[0].sourceType).toBe(NodeTypeENUM.FLOW);
    expect(edges[0].sourceVertexId).toBe(fixture.vertexId);
  });

  it('GET /dependency-graph/inbound returns the edge via the REST API', async () => {
    const orgId = fixture.seeded.org.organizationId;
    const connectorInstanceId = fixture.connectorInstance.connectorInstanceId;

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/dependency-graph/inbound`).query({ targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: connectorInstanceId }).set('Authorization', `Bearer ${owner.accessToken}`).expect(200);

    const body = jsonBody<EdgesWithNamesDTO>(res);
    expect(body).toHaveProperty('edges');
    expect(body).toHaveProperty('nodeNames');
    expect(body.edges).toHaveLength(1);

    const edge = body.edges[0];
    expect(edge.sourceId).toBe(fixture.seeded.flow.flowId);
    expect(edge.targetId).toBe(connectorInstanceId);
    expect(edge.edgeKind).toBe(EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE);
    expect(edge.targetType).toBe(NodeTypeENUM.CONNECTOR_INSTANCE);
    expect(edge.organizationId).toBe(orgId);
    // nodeNames maps the connector instance id to its name
    expect(typeof body.nodeNames).toBe('object');
    expect(body.nodeNames[connectorInstanceId]).toBeDefined();
  });
});
