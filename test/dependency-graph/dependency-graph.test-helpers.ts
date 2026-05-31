/**
 * Shared helpers for dependency-graph e2e tests (I1–I6).
 *
 * Provides a factory that seeds a Flow whose draft graph contains one vertex
 * referencing a ConnectorInstance so the dependency-graph extractor has
 * something to find when the flow is published.
 *
 * Cleanup relies on deleteSeededOrg from seedFixtures — the flow_dependency_edges
 * table has an ON DELETE CASCADE FK on organizationId, so org deletion removes
 * edges automatically.
 */

import { randomUUID } from 'node:crypto';
import { Connector, ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorEnvironmentENUM, ConnectorInstance, ConnectorStatusENUM, Flow, FlowSecretBinding, FlowVersion, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';

/**
 * Seeds an org + flow whose draft version graph contains a single component
 * vertex whose `data.connectorInstanceId` field points at a freshly-created
 * ConnectorInstance.  The fixture is ready to PATCH then POST /publish.
 */
export interface DependencyGraphFixture {
  seeded: SeededFixture;
  connectorInstance: ConnectorInstance;
  /** UUID used as the xyflow node id (also stored in sourceVertexId). */
  vertexId: string;
}

export async function seedFlowWithConnectorInstanceVertex(ds: DataSource): Promise<DependencyGraphFixture> {
  // 1. Seed org + flow (with the standard echo-component graph).
  const seeded = await seedOrgAndFlow(ds);

  // 2. Ensure a catalog Connector row exists.  Use the system connector that
  //    connectorSeed.service.ts seeds at application bootstrap — it has all
  //    required columns (authType, allowedAuthTypes) already populated.
  //    Fall back to creating one only if the system connector is missing.
  const connectorRepo = ds.getRepository(Connector);
  let connector = await connectorRepo.findOne({ where: { vendor: 'system' } });
  if (!connector) {
    connector = await connectorRepo.save(
      connectorRepo.create({
        vendor: 'system',
        displayName: 'System (built-in)',
        category: ConnectorCategoryENUM.OTHER,
        icon: 'cog',
        authType: ConnectorAuthTypeENUM.NONE,
        allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
        status: ConnectorStatusENUM.GA,
        docsUrl: null,
        deprecationNote: null,
      }),
    );
  }

  // 3. Create a ConnectorInstance scoped to the seeded org.
  const instanceRepo = ds.getRepository(ConnectorInstance);
  const connectorInstance: ConnectorInstance = await instanceRepo.save(
    instanceRepo.create({
      organizationId: seeded.org.organizationId,
      connectorId: connector.connectorId,
      name: 'E2E Dep-Graph Instance',
      environment: ConnectorEnvironmentENUM.PRODUCTION,
      enabled: true,
      config: {},
    }),
  );

  // 4. Create a NEW draft FlowVersion whose graph contains a vertex whose data
  //    carries connectorInstanceId, and point flow.draftVersionId at it.
  //
  //    seedOrgAndFlow sets publishedVersionId = draftVersionId = v1, which causes
  //    FlowService.publish to take the idempotent early-return path (draft already
  //    published) and NOT emit flow.published.  By inserting a distinct draft row
  //    we force the service to do real publish work and fire the event.
  const flow = seeded.flow;
  const versionRepo = ds.getRepository(FlowVersion);
  const flowRepo = ds.getRepository(Flow);

  const latestFlow = await flowRepo.findOneOrFail({ where: { flowId: flow.flowId } });
  const publishedVersionId = latestFlow.publishedVersionId!;
  const publishedVersion = await versionRepo.findOneOrFail({ where: { flowVersionId: publishedVersionId } });

  // Insert a new draft version whose graph has a vertex referencing the
  // connector instance.  The componentId field can be any string — the
  // FlowConnectorInstanceExtractor looks only at `data.connectorInstanceId`
  // (a UUID-shaped string) and does not care about componentId.
  // validateGraphFull at publish time validates inputs against the manifest.
  // Use s3.s3_delete which has connectorInstanceId as a declared required input,
  // plus `key` (also required, a plain string). Fill both so publish passes.
  //
  // IMPORTANT: sourceVertexId in flow_dependency_edges is a UUID column — the
  // xyflow node id must be a valid UUID (not a human-readable string like 'vertex-1').
  const vertexId = randomUUID();
  const draftGraph = {
    nodes: [
      {
        id: vertexId,
        type: 'component',
        position: { x: 0, y: 0 },
        data: {
          componentId: 's3.s3_delete',
          connectorInstanceId: connectorInstance.connectorInstanceId,
          key: 'e2e-test-key',
        },
      },
    ],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  const newDraft = await versionRepo.save(
    versionRepo.create({
      organizationId: seeded.org.organizationId,
      flowId: flow.flowId,
      versionNumber: (publishedVersion.versionNumber ?? 1) + 1,
      data: draftGraph,
      publishedAt: null,
      createdByUserId: seeded.seedUserId,
    }),
  );

  // Point the flow's draftVersionId at the new (unpublished) version.
  await flowRepo.update({ flowId: flow.flowId }, { draftVersionId: newDraft.flowVersionId });

  return { seeded, connectorInstance, vertexId };
}

/**
 * Removes the ConnectorInstance created by seedFlowWithConnectorInstanceVertex.
 * Must be called BEFORE deleteSeededOrg because ConnectorInstance has an
 * ON DELETE RESTRICT FK on organizationId (or similar — explicit delete is
 * safest here).
 */
export async function deleteConnectorInstance(ds: DataSource, connectorInstance: ConnectorInstance): Promise<void> {
  await ds.getRepository(ConnectorInstance).delete({ connectorInstanceId: connectorInstance.connectorInstanceId });
}

// ──────────────────────────────────────────────────────────────────────────────
// Secret-ref fixtures (I6)
// ──────────────────────────────────────────────────────────────────────────────

export interface SecretRefFixture {
  seeded: SeededFixture;
  secretRef: SecretRef;
  /** UUID used as the xyflow node id (also stored in sourceVertexId). */
  vertexId: string;
}

/**
 * Seeds an org + flow + SecretRef + FlowSecretBinding so the
 * FlowSecretRefExtractor can build a FLOW_USES_SECRET_REF edge when
 * DependencyGraphService.extractEdgesForFlow is called.
 *
 * Design: avoids the HTTP publish path entirely.  The FlowSecretRefExtractor
 * reads FlowSecretBinding rows — it does not require a specific component to be
 * in the installed @kineticflux/runner manifest.  We:
 *   1. Seed org + flow (seedOrgAndFlow already sets publishedVersionId = v1).
 *   2. Create SecretRef directly in DB (no VaultClient call needed).
 *   3. Insert a FlowSecretBinding row pointing from the published flow's
 *      vertexId to the SecretRef.
 *
 * The test then calls DependencyGraphService.extractEdgesForFlow(flowId, orgId)
 * directly via the NestJS DI (moduleRef.get) to create the edge synchronously,
 * avoiding the async @OnEvent path.  This mirrors the extractor unit tests.
 *
 * Component note: the FlowSecretRefExtractor reads componentName from
 * node.data.componentName (or node.data.label, or the nodeId as fallback).
 * We set componentName in the published version's graph so the edge carries a
 * human-readable name in the DEPENDENT_FLOWS_EXIST detail list.
 */
export async function seedFlowWithSecretRefVertex(ds: DataSource): Promise<SecretRefFixture> {
  const seeded = await seedOrgAndFlow(ds);
  const { org, flow } = seeded;

  // 1. Insert a SecretRef directly (no Vault write needed for dep-graph tests).
  const secretRefRepo = ds.getRepository(SecretRef);
  const secretRef = await secretRefRepo.save(
    secretRefRepo.create({
      organizationId: org.organizationId,
      name: `e2e-dep-graph-secret-${Date.now()}`,
      kind: SecretKindENUM.API_KEY,
      vaultPath: `orgs/${org.organizationId}/e2e-dep-graph-placeholder`,
      isActive: true,
    }),
  );

  // 2. Create a new published version whose graph contains one node with a
  //    valid UUID as its id (the flow_dependency_edges.sourceVertexId column is
  //    a UUID column and rejects non-UUID strings like 'v1').
  //    seedOrgAndFlow sets publishedVersionId = draftVersionId = v1; we insert
  //    a new version and update both pointers so the flow is "published" on v2.
  const vertexId = randomUUID();
  const versionRepo = ds.getRepository(FlowVersion);
  const flowRepo = ds.getRepository(Flow);
  const latestFlow = await flowRepo.findOneOrFail({ where: { flowId: flow.flowId } });
  const existingVersion = await versionRepo.findOneOrFail({
    where: { flowVersionId: latestFlow.publishedVersionId! },
  });

  const newGraph = {
    nodes: [
      {
        id: vertexId,
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: 'echo', componentName: 'e2e-secret-ref-test-component' },
      },
    ],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  const v2 = await versionRepo.save(
    versionRepo.create({
      organizationId: org.organizationId,
      flowId: flow.flowId,
      versionNumber: (existingVersion.versionNumber ?? 1) + 1,
      data: newGraph,
      publishedAt: new Date(),
      createdByUserId: seeded.seedUserId,
    }),
  );

  // Update both pointers so the flow is published on v2.
  await flowRepo.update({ flowId: flow.flowId }, { publishedVersionId: v2.flowVersionId, draftVersionId: v2.flowVersionId });

  // 3. Insert the FlowSecretBinding row directly.  The FlowSecretRefExtractor
  //    reads bindings by (flowId, organizationId) — no manifest lookup needed.
  const bindingRepo = ds.getRepository(FlowSecretBinding);
  await bindingRepo.save(
    bindingRepo.create({
      organizationId: org.organizationId,
      flowId: flow.flowId,
      nodeId: vertexId,
      secretRefId: secretRef.secretRefId,
      fieldPath: 'data.apiToken',
    }),
  );

  return { seeded, secretRef, vertexId };
}

/**
 * Removes the FlowSecretBinding rows created by seedFlowWithSecretRefVertex.
 * The SecretRef itself is cascade-deleted by deleteSeededOrg.
 * Must be called before deleteSeededOrg only when the FlowSecretBinding's
 * ON DELETE RESTRICT on secretRefId would block the SecretRef deletion.
 * In practice deleteSeededOrg deletes FlowSecretBindings first, so this
 * helper is a no-op placeholder provided for symmetry.
 */
export async function deleteSecretRefFixtureBindings(ds: DataSource, secretRef: SecretRef): Promise<void> {
  await ds.getRepository(FlowSecretBinding).delete({ secretRefId: secretRef.secretRefId });
}
