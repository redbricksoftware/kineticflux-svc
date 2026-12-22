import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { EdgeKindENUM, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import type { DependentFlowDTO } from '@kineticflux/shared-dto/dependency-graph/dependencyGraph.dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';

/** 409 ConflictException body spread for DEPENDENT_FLOWS_EXIST. */
interface DependentFlowsConflict {
  code: string;
  dependentFlows: DependentFlowDTO[];
}
import { seedFlowWithConnectorInstanceVertex, deleteConnectorInstance, type DependencyGraphFixture } from './dependency-graph.test-helpers.js';

/**
 * I3 — DELETE /organizations/:orgId/connectors/:id is blocked with 409
 * DEPENDENT_FLOWS_EXIST when the connector instance is still referenced by a
 * published flow, also with ?force=true (D19): see force-delete-instance.e2e-spec.ts
 * for what force does allow.
 *
 * OWNER-has-admin resolution:
 *   The B2 migration (AddDependencyGraphPermissionEnums1781000000001) grants
 *   ORG_DEPENDENCY_GRAPH_ADMIN to OWNER and ADMIN roles.  bootstrapTestUser
 *   with RoleENUM.ADMIN and the ORG_DEPENDENCY_GRAPH_ADMIN perm in the array
 *   therefore produces a JWT whose userPermissions entry already includes the
 *   admin permission — a single user is sufficient for both the blocked path
 *   (same user without ?force=true) and the force path (same user with
 *   ?force=true).
 *
 * Route: DELETE /organizations/:orgId/connectors/:id
 *   (ConnectorInstanceController is bound to @Controller('organizations/:orgId/connectors'))
 */
describe('Dependency Graph E2E — delete instance blocked, also with force=true (I3)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  // ── Blocked path (no ?force) ─────────────────────────────────────────────
  let blockedFixture: DependencyGraphFixture;
  let blockedOwner: BootstrappedUser;

  // ── Force path (?force=true + ORG_DEPENDENCY_GRAPH_ADMIN) ────────────────
  let forceFixture: DependencyGraphFixture;
  let forceOwner: BootstrappedUser;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    // ── Seed the blocked-path fixture ──────────────────────────────────────
    blockedFixture = await seedFlowWithConnectorInstanceVertex(ds);
    blockedOwner = await bootstrapTestUser(
      ds,
      blockedFixture.seeded.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN],
      RoleENUM.ADMIN,
    );

    // Publish the blocked-path flow so edges exist.
    await request(httpServer(app)).post(`/organizations/${blockedFixture.seeded.org.organizationId}/flows/${blockedFixture.seeded.flow.flowId}/publish`).set('Authorization', `Bearer ${blockedOwner.accessToken}`).expect(200);

    // Poll until the edge row is present so the DELETE sees it.
    const edgeRepo = ds.getRepository(FlowDependencyEdge);
    for (let i = 0; i < 40; i++) {
      const edges = await edgeRepo.find({
        where: {
          organizationId: blockedFixture.seeded.org.organizationId,
          sourceId: blockedFixture.seeded.flow.flowId,
          targetId: blockedFixture.connectorInstance.connectorInstanceId,
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
        },
      });
      if (edges.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // ── Seed the force-path fixture ────────────────────────────────────────
    forceFixture = await seedFlowWithConnectorInstanceVertex(ds);
    forceOwner = await bootstrapTestUser(
      ds,
      forceFixture.seeded.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN],
      RoleENUM.ADMIN,
    );

    // Publish the force-path flow so edges exist.
    await request(httpServer(app)).post(`/organizations/${forceFixture.seeded.org.organizationId}/flows/${forceFixture.seeded.flow.flowId}/publish`).set('Authorization', `Bearer ${forceOwner.accessToken}`).expect(200);

    // Poll until the force-path edge row is present.
    const forceEdgeRepo = ds.getRepository(FlowDependencyEdge);
    for (let i = 0; i < 40; i++) {
      const edges = await forceEdgeRepo.find({
        where: {
          organizationId: forceFixture.seeded.org.organizationId,
          sourceId: forceFixture.seeded.flow.flowId,
          targetId: forceFixture.connectorInstance.connectorInstanceId,
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
        },
      });
      if (edges.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  afterAll(async () => {
    // Blocked path: connector instance was NOT deleted by the test — clean up.
    await deleteConnectorInstance(ds, blockedFixture.connectorInstance);
    await deleteSeededOrg(ds, blockedFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, blockedOwner);

    await deleteConnectorInstance(ds, forceFixture.connectorInstance);
    await deleteSeededOrg(ds, forceFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, forceOwner);

    await app.close();
  });

  it('returns 409 DEPENDENT_FLOWS_EXIST with vertex-level detail when dependent flows exist', async () => {
    const orgId = blockedFixture.seeded.org.organizationId;
    const connectorInstanceId = blockedFixture.connectorInstance.connectorInstanceId;

    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/connectors/${connectorInstanceId}`).set('Authorization', `Bearer ${blockedOwner.accessToken}`).expect(409);

    // NestJS ConflictException(obj) spreads the object directly into the
    // response body: { code, dependentFlows, statusCode }.
    const body = jsonBody<DependentFlowsConflict>(res);
    expect(body.code).toBe('DEPENDENT_FLOWS_EXIST');
    expect(Array.isArray(body.dependentFlows)).toBe(true);
    expect(body.dependentFlows).toHaveLength(1);

    const dep = body.dependentFlows[0];
    expect(dep.flowId).toBe(blockedFixture.seeded.flow.flowId);
    expect(dep.vertexId).toBe(blockedFixture.vertexId);
    expect(typeof dep.componentName).toBe('string');
    expect(typeof dep.inputName).toBe('string');
  });

  it('?force=true by an ORG_DEPENDENCY_GRAPH_ADMIN user passes the graph guard, but not the check of the published version', async () => {
    const orgId = forceFixture.seeded.org.organizationId;
    const connectorInstanceId = forceFixture.connectorInstance.connectorInstanceId;

    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/connectors/${connectorInstanceId}`).query({ force: 'true' }).set('Authorization', `Bearer ${forceOwner.accessToken}`).expect(409);
    expect(jsonBody<DependentFlowsConflict>(res).code).toBe('CONNECTOR_INSTANCE_IN_USE');
  });
});
