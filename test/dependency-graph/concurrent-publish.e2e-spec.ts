import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  ConnectorInstance,
  EdgeKindENUM,
  FlowDependencyEdge,
  NodeTypeENUM,
  PermissionENUM,
  RoleENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';
import {
  seedFlowWithConnectorInstanceVertex,
  deleteConnectorInstance,
  type DependencyGraphFixture,
} from './dependency-graph.test-helpers.js';
import { DependencyGraphService } from '../../src/dependency-graph/services/dependencyGraph.service.js';

/**
 * I5 — Concurrent calls to extractEdgesForFlow for the same flow serialize
 * cleanly via pg_advisory_xact_lock and do not produce duplicate or missing rows.
 *
 * Scenario:
 *   1. Seed an org + flow with one connector-instance vertex (same fixture as I1).
 *   2. Publish the flow once via the REST API to establish the initial edge row
 *      and to ensure the service has performed at least one real extract.
 *   3. Race three extractEdgesForFlow calls in parallel via Promise.all against
 *      the same flowId + organizationId.
 *   4. Assert:
 *      a. All three resolve without throwing.
 *      b. The table has EXACTLY 1 edge row for this flow (no duplicates from
 *         interleaved INSERT, no missing row from racing DELETE).
 *      c. The surviving row's targetId + edgeKind are correct.
 *
 * The advisory-lock path under test is:
 *   SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
 * in dependencyGraph.service.ts:extractEdgesForFlow. Without the lock, two
 * concurrent transactions each execute DELETE … then INSERT, which can produce
 * two edge rows (both inserts commit after both deletes) or zero rows (one txn
 * rolls back just after deleting, before the other's insert commits).
 */
describe('Dependency Graph E2E — concurrent extracts serialize via advisory lock (I5)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: DependencyGraphFixture;
  let owner: BootstrappedUser;
  let service: DependencyGraphService;
  let secondConnectorInstance: ConnectorInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    service = moduleRef.get(DependencyGraphService);

    // Seed an org with a flow whose draft graph references a ConnectorInstance.
    fixture = await seedFlowWithConnectorInstanceVertex(ds);
    const orgId = fixture.seeded.org.organizationId;

    // Bootstrap an ADMIN user with FLOW_PUBLISH + graph permissions.
    owner = await bootstrapTestUser(
      ds,
      orgId,
      jwt,
      [
        PermissionENUM.FLOW_READ,
        PermissionENUM.FLOW_EDIT,
        PermissionENUM.FLOW_PUBLISH,
        PermissionENUM.ORG_DEPENDENCY_GRAPH_READ,
      ],
      RoleENUM.ADMIN,
    );

    // Publish the flow once so the edge row is created and the service has done
    // at least one extract cycle before the concurrency test.
    await request(app.getHttpServer())
      .post(`/organizations/${orgId}/flows/${fixture.seeded.flow.flowId}/publish`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(200);

    // Poll until the edge row from the first publish is present.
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
    //   1. Second connector instance (if seeded) — ON DELETE NO ACTION on orgId.
    //   2. Primary connector instance — same constraint.
    //   3. deleteSeededOrg — cascades flow_dependency_edges via ON DELETE CASCADE.
    //   4. bootstrapped user.
    if (secondConnectorInstance) {
      await deleteConnectorInstance(ds, secondConnectorInstance);
    }
    await deleteConnectorInstance(ds, fixture.connectorInstance);
    await deleteSeededOrg(ds, fixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, owner);
    await app.close();
  });

  it('three concurrent extractEdgesForFlow calls all resolve without throwing', async () => {
    const { flowId } = fixture.seeded.flow;
    const { organizationId } = fixture.seeded.org;

    // Race 3 extracts for the same flow. The advisory lock serializes them.
    // If any call throws, Promise.all rejects and the test fails.
    await expect(
      Promise.all([
        service.extractEdgesForFlow(flowId, organizationId),
        service.extractEdgesForFlow(flowId, organizationId),
        service.extractEdgesForFlow(flowId, organizationId),
      ]),
    ).resolves.not.toThrow();
  });

  it('final row count is exactly 1 — no duplicates and no missing rows', async () => {
    const { flowId } = fixture.seeded.flow;
    const { organizationId } = fixture.seeded.org;

    const rows = await ds.query(
      'SELECT * FROM flow_dependency_edges WHERE "sourceId" = $1 AND "organizationId" = $2',
      [flowId, organizationId],
    );

    // The flow graph has exactly 1 vertex referencing 1 connector instance.
    // A race without the advisory lock could produce 0 (DELETE won against both
    // INSERTs) or 2/3 (multiple INSERTs committed before either DELETE).
    expect(rows).toHaveLength(1);
  });

  it('the surviving edge row has the correct targetId and edgeKind', async () => {
    const { flowId } = fixture.seeded.flow;
    const { organizationId } = fixture.seeded.org;
    const { connectorInstanceId } = fixture.connectorInstance;

    const rows = await ds.query(
      'SELECT * FROM flow_dependency_edges WHERE "sourceId" = $1 AND "organizationId" = $2',
      [flowId, organizationId],
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].targetId).toBe(connectorInstanceId);
    expect(rows[0].edgeKind).toBe(EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE);
    expect(rows[0].targetType).toBe(NodeTypeENUM.CONNECTOR_INSTANCE);
    expect(rows[0].organizationId).toBe(organizationId);
    expect(rows[0].sourceId).toBe(flowId);
  });
});
