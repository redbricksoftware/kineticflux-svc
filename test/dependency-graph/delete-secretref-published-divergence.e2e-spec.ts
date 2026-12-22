import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { EdgeKindENUM, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, RoleENUM, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { DependencyGraphService } from '../../src/dependency-graph/services/dependencyGraph.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';
import { seedFlowWithSecretRefVertex, seedNeverPublishedFlowWithSecretDraft, seedPublishedFlowWithSecretInTwoFields, divergeDraftRemovingSecret, type SecretRefFixture } from './dependency-graph.test-helpers.js';

interface DeleteResult {
  hardDeleted: boolean;
}
interface DependentFlowsConflict {
  code: string;
  dependentFlows: Array<{ flowId: string; vertexId: string; componentName: string; inputName: string }>;
}

/**
 * SVC-BUG-289 regression — the FlowSecretRefExtractor now derives
 * FLOW_USES_SECRET_REF edges from the PUBLISHED FlowVersion graph, not the
 * draft-tracked FlowSecretBinding table. This closes the data-loss hole the
 * existing delete-secretref-blocked.e2e-spec.ts misses: it never diverges the
 * published graph from the draft, so it cannot catch a draft edit tearing down a
 * still-published flow's secret edge.
 *
 * Three cases:
 *   1. DIVERGENCE (the bug): publish flow using S → draft removes S's field
 *      WITHOUT publishing → a re-extract (binding event / nightly reconciler)
 *      must NOT tear down the edge → DELETE S is still blocked 409.
 *   2. NEGATIVE (no over-block): a secret used only in a NEVER-published draft
 *      has no edge → DELETE succeeds (not blocked).
 *   3. BUG-290: the same secret referenced in two fields of one node extracts to
 *      exactly one edge (no 23505 partial-unique violation).
 *
 * Uses extractEdgesForFlow directly (not POST /publish) — the installed runner
 * manifest may lag the source tree and reject unknown components at publish
 * validation; the dep-graph e2e tests the extractor + DELETE gate, mirroring the
 * existing dep-graph suites.
 */
describe('Dependency Graph E2E — SVC-BUG-289 published-vs-draft divergence (secret DELETE-safety)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let graphService: DependencyGraphService;

  let divergeFixture: SecretRefFixture;
  let divergeOwner: BootstrappedUser;
  let neverPubFixture: SecretRefFixture;
  let neverPubOwner: BootstrappedUser;
  let twoFieldFixture: SecretRefFixture;

  const perms = [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.SECRET_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    graphService = moduleRef.get(DependencyGraphService);

    divergeFixture = await seedFlowWithSecretRefVertex(ds);
    divergeOwner = await bootstrapTestUser(ds, divergeFixture.seeded.org.organizationId, jwt, perms, RoleENUM.ADMIN);

    neverPubFixture = await seedNeverPublishedFlowWithSecretDraft(ds);
    neverPubOwner = await bootstrapTestUser(ds, neverPubFixture.seeded.org.organizationId, jwt, perms, RoleENUM.ADMIN);

    twoFieldFixture = await seedPublishedFlowWithSecretInTwoFields(ds);
  }, 90_000);

  afterAll(async () => {
    // Diverge fixture: S was NOT deleted (409). Bindings for S were already
    // removed by divergeDraftRemovingSecret; deleteSeededOrg clears the rest.
    await deleteSeededOrg(ds, divergeFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, divergeOwner);

    await deleteSeededOrg(ds, neverPubFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, neverPubOwner);

    await deleteSeededOrg(ds, twoFieldFixture.seeded.org.organizationId);

    await app.close();
  });

  const secretEdges = (orgId: string, flowId: string, secretRefId: string) =>
    ds.getRepository(FlowDependencyEdge).find({
      where: { organizationId: orgId, sourceId: flowId, targetId: secretRefId, targetType: NodeTypeENUM.SECRET_REF, edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF },
    });

  it('keeps the published edge (and blocks DELETE 409) after a draft removes the secret field without publishing', async () => {
    const orgId = divergeFixture.seeded.org.organizationId;
    const flowId = divergeFixture.seeded.flow.flowId;
    const secretRefId = divergeFixture.secretRef.secretRefId;

    // 1. Published flow references S → extract builds the edge.
    await graphService.extractEdgesForFlow(flowId, orgId);
    expect(await secretEdges(orgId, flowId, secretRefId)).toHaveLength(1);

    // 2. Draft edit drops S's field (no publish) + rebuildBindings removes the
    //    binding row. The published version still references S.
    await divergeDraftRemovingSecret(ds, divergeFixture);

    // 3. A re-extract (as onBindingDeleted / the nightly reconciler triggers)
    //    must NOT tear down the edge, because the PUBLISHED graph still uses S.
    //    (Pre-fix: the binding-table read produced 0 edges here → data loss.)
    await graphService.extractEdgesForFlow(flowId, orgId);
    expect(await secretEdges(orgId, flowId, secretRefId)).toHaveLength(1);

    // 4. DELETE is blocked 409 — the running published flow's secret is safe.
    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/secret-refs/${secretRefId}`).set('Authorization', `Bearer ${divergeOwner.accessToken}`).expect(409);
    const body = jsonBody<DependentFlowsConflict>(res);
    expect(body.code).toBe('DEPENDENT_FLOWS_EXIST');
    expect(body.dependentFlows).toHaveLength(1);
    expect(body.dependentFlows[0].flowId).toBe(flowId);
    expect(body.dependentFlows[0].inputName).toBe('data.apiToken');

    // The secret is still active and recoverable.
    const still = await ds.getRepository(SecretRef).findOne({ where: { secretRefId } });
    expect(still).not.toBeNull();
    expect(still!.isActive).toBe(true);
  });

  it('does NOT over-block: a secret used only in a NEVER-published draft is deletable (no 409)', async () => {
    const orgId = neverPubFixture.seeded.org.organizationId;
    const flowId = neverPubFixture.seeded.flow.flowId;
    const secretRefId = neverPubFixture.secretRef.secretRefId;

    // No published version → extract produces no edge.
    await graphService.extractEdgesForFlow(flowId, orgId);
    expect(await secretEdges(orgId, flowId, secretRefId)).toHaveLength(0);

    // DELETE succeeds (soft-delete branch — a draft-derived binding still
    // exists, so the row is deactivated rather than hard-removed). NOT a 409.
    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/secret-refs/${secretRefId}`).set('Authorization', `Bearer ${neverPubOwner.accessToken}`).expect(200);
    expect(typeof jsonBody<DeleteResult>(res).hardDeleted).toBe('boolean');

    const row = await ds.getRepository(SecretRef).findOne({ where: { secretRefId } });
    expect(row).not.toBeNull();
    expect(row!.isActive).toBe(false);
  });

  it('BUG-290: the same secret referenced in two fields of one node extracts to exactly one edge (no 23505)', async () => {
    const orgId = twoFieldFixture.seeded.org.organizationId;
    const flowId = twoFieldFixture.seeded.flow.flowId;
    const secretRefId = twoFieldFixture.secretRef.secretRefId;

    // Must not throw a unique-violation on insert.
    await expect(graphService.extractEdgesForFlow(flowId, orgId)).resolves.toBeDefined();
    expect(await secretEdges(orgId, flowId, secretRefId)).toHaveLength(1);
  });
});
