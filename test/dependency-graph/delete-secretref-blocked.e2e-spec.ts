import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { EdgeKindENUM, FlowDependencyEdge, NodeTypeENUM, PermissionENUM, RoleENUM, SecretRef } from '@kineticflux/shared-dto';
import type { DependentFlowDTO } from '@kineticflux/shared-dto/dependency-graph/dependencyGraph.dto';
import { AppModule } from '../../src/app.module.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { DependencyGraphService } from '../../src/dependency-graph/services/dependencyGraph.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg } from '../helpers/seedFixtures.js';

/** 409 ConflictException body spread for DEPENDENT_FLOWS_EXIST. */
interface DependentFlowsConflict {
  code: string;
  dependentFlows: DependentFlowDTO[];
}

/** DELETE /secret-refs/:id soft-delete result envelope. */
interface DeleteResult {
  hardDeleted: boolean;
}
import { seedFlowWithSecretRefVertex, deleteSecretRefFixtureBindings, type SecretRefFixture } from './dependency-graph.test-helpers.js';

/**
 * I6 — DELETE /organizations/:orgId/secret-refs/:secretRefId is blocked with
 * 409 DEPENDENT_FLOWS_EXIST when the secret ref is still referenced by a
 * published flow.  An ADMIN user who also holds ORG_DEPENDENCY_GRAPH_ADMIN can
 * bypass the guard with ?force=true and receives 200 { hardDeleted: false }
 * because FlowSecretBinding rows still exist (soft-delete branch).
 *
 * Flow of evidence:
 *   1. SecretRef created directly in DB (no Vault call needed for this test).
 *   2. A FlowSecretBinding row is inserted directly, pointing from the seeded
 *      flow's published vertex (id='v1') to the SecretRef.
 *   3. DependencyGraphService.extractEdgesForFlow is called directly (no HTTP
 *      publish round-trip) to create the FLOW_USES_SECRET_REF edge.  This
 *      mirrors the I1 extractor path but avoids publish validation, which
 *      would reject an unknown component in the installed runner manifest.
 *   4. DELETE without ?force → 409 DEPENDENT_FLOWS_EXIST.
 *   5. DELETE with ?force=true → 200 { hardDeleted: false } (bindings still exist).
 *
 * Design rationale — why not POST /publish:
 *   The installed @kineticflux/runner in svc/node_modules may be behind the
 *   local source tree; Zendesk and other recently-added connectors may not be
 *   in the installed manifest.  FlowService.validateGraphFull rejects unknown
 *   component IDs with 422.  The dep-graph e2e is testing the DELETE guard, not
 *   the publish → extractor pipeline (that is I1's job).  Calling
 *   extractEdgesForFlow directly is the idiomatic test path for dep-graph edge
 *   seeding — the unit tests use the same approach.
 *
 * OWNER-has-admin resolution:
 *   The B2 migration (AddDependencyGraphPermissionEnums1781000000001) grants
 *   ORG_DEPENDENCY_GRAPH_ADMIN to OWNER and ADMIN roles.  A single ADMIN user
 *   suffices for both the blocked path (no ?force) and the force path (?force=true).
 */
describe('Dependency Graph E2E — delete secret-ref blocked, force=true admin succeeds (I6)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let graphService: DependencyGraphService;

  // ── Blocked path (no ?force) ─────────────────────────────────────────────
  let blockedFixture: SecretRefFixture;
  let blockedOwner: BootstrappedUser;

  // ── Force path (?force=true + ORG_DEPENDENCY_GRAPH_ADMIN) ────────────────
  let forceFixture: SecretRefFixture;
  let forceOwner: BootstrappedUser;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
        // and rethrows on failure — the mock must be present.
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    graphService = moduleRef.get(DependencyGraphService);

    // ── Seed the blocked-path fixture ──────────────────────────────────────
    blockedFixture = await seedFlowWithSecretRefVertex(ds);
    blockedOwner = await bootstrapTestUser(
      ds,
      blockedFixture.seeded.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.SECRET_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN],
      RoleENUM.ADMIN,
    );

    // Drive the extractor directly so the FLOW_USES_SECRET_REF edge row exists
    // before the DELETE test runs.  This avoids the async @OnEvent path and the
    // publish-validation path (which rejects unknown components).
    await graphService.extractEdgesForFlow(blockedFixture.seeded.flow.flowId, blockedFixture.seeded.org.organizationId);

    // Sanity-check: the edge must now be present.
    const edgeRepo = ds.getRepository(FlowDependencyEdge);
    const blockedEdges = await edgeRepo.find({
      where: {
        organizationId: blockedFixture.seeded.org.organizationId,
        sourceId: blockedFixture.seeded.flow.flowId,
        targetId: blockedFixture.secretRef.secretRefId,
        targetType: NodeTypeENUM.SECRET_REF,
        edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF,
      },
    });
    if (blockedEdges.length === 0) {
      throw new Error('Blocked-path setup failed: FLOW_USES_SECRET_REF edge not created');
    }

    // ── Seed the force-path fixture ────────────────────────────────────────
    forceFixture = await seedFlowWithSecretRefVertex(ds);
    forceOwner = await bootstrapTestUser(
      ds,
      forceFixture.seeded.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_PUBLISH, PermissionENUM.SECRET_MANAGE, PermissionENUM.ORG_DEPENDENCY_GRAPH_READ, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN],
      RoleENUM.ADMIN,
    );

    await graphService.extractEdgesForFlow(forceFixture.seeded.flow.flowId, forceFixture.seeded.org.organizationId);

    const forceEdges = await edgeRepo.find({
      where: {
        organizationId: forceFixture.seeded.org.organizationId,
        sourceId: forceFixture.seeded.flow.flowId,
        targetId: forceFixture.secretRef.secretRefId,
        targetType: NodeTypeENUM.SECRET_REF,
        edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF,
      },
    });
    if (forceEdges.length === 0) {
      throw new Error('Force-path setup failed: FLOW_USES_SECRET_REF edge not created');
    }
  }, 90_000);

  afterAll(async () => {
    // Blocked path: SecretRef was NOT deleted by the test — clean up bindings
    // first (ON DELETE RESTRICT on secretRefId), then let deleteSeededOrg handle
    // the SecretRef row (it deletes SecretRefs scoped to the org).
    await deleteSecretRefFixtureBindings(ds, blockedFixture.secretRef);
    await deleteSeededOrg(ds, blockedFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, blockedOwner);

    // Force path: SecretRef was soft-deleted (?force=true) but the row is NOT
    // hard-deleted (bindings still exist → soft-delete branch).  deleteSeededOrg
    // removes bindings first, then the SecretRef row (isActive=false).
    await deleteSeededOrg(ds, forceFixture.seeded.org.organizationId);
    await deleteBootstrappedUser(ds, forceOwner);

    await app.close();
  });

  it('returns 409 DEPENDENT_FLOWS_EXIST with vertex-level detail when dependent flows exist', async () => {
    const orgId = blockedFixture.seeded.org.organizationId;
    const secretRefId = blockedFixture.secretRef.secretRefId;

    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/secret-refs/${secretRefId}`).set('Authorization', `Bearer ${blockedOwner.accessToken}`).expect(409);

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

    // SecretRef must still be active after a blocked delete.
    const still = await ds.getRepository(SecretRef).findOne({ where: { secretRefId } });
    expect(still).not.toBeNull();
    expect(still!.isActive).toBe(true);
  });

  it('returns 200 { hardDeleted: false } when ?force=true passed by ORG_DEPENDENCY_GRAPH_ADMIN', async () => {
    const orgId = forceFixture.seeded.org.organizationId;
    const secretRefId = forceFixture.secretRef.secretRefId;

    const res = await request(httpServer(app)).delete(`/organizations/${orgId}/secret-refs/${secretRefId}`).query({ force: 'true' }).set('Authorization', `Bearer ${forceOwner.accessToken}`).expect(200);

    // Bindings still exist → soft-delete branch → hardDeleted: false.
    expect(jsonBody<DeleteResult>(res).hardDeleted).toBe(false);

    // The SecretRef row persists but is marked inactive.
    const row = await ds.getRepository(SecretRef).findOne({ where: { secretRefId } });
    expect(row).not.toBeNull();
    expect(row!.isActive).toBe(false);
  });
});
