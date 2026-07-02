import { Flow, type FlowGraph, FlowRun, FlowSecretBinding, FlowVersion, Organization, RoleMembership, RunPriorityTierENUM, SecretAccessLog, SecretRef, User } from '@kineticflux/shared-dto';
import { DataSource, type QueryDeepPartialEntity, Repository } from 'typeorm';

export const EMPTY_FLOW_GRAPH: FlowGraph = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

export interface SeededFixture {
  org: Organization;
  flow: Flow;
  seedUserId: string;
}

export async function seedOrgAndFlow(ds: DataSource, opts: { tier?: RunPriorityTierENUM; flowGraph?: FlowGraph } = {}): Promise<SeededFixture> {
  const orgRepo: Repository<Organization> = ds.getRepository(Organization);
  const flowRepo: Repository<Flow> = ds.getRepository(Flow);
  const versionRepo: Repository<FlowVersion> = ds.getRepository(FlowVersion);
  const userRepo: Repository<User> = ds.getRepository(User);
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const org = await orgRepo.save(
    orgRepo.create({
      name: `e2e-org-${stamp}`,
      slug: `e2e-${stamp}`,
      isActive: true,
      runsMaxConcurrent: 5,
      runsPriorityTier: opts.tier ?? RunPriorityTierENUM.DEFAULT,
    }),
  );
  // FlowVersion.createdByUserId is non-null with no ON DELETE behavior — if we
  // reused another suite's bootstrap user, that suite's afterAll teardown
  // would later try to delete it and trip the FK. Always mint a dedicated
  // seed user that the same suite owns and tears down via deleteSeededOrg.
  const seedUser = await userRepo.save(
    userRepo.create({
      emailOrUserName: `seed-${stamp}@e2e.test`,
      name: `seed-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }) as Partial<User>,
  );
  const flow = await flowRepo.save(
    flowRepo.create({
      organizationId: org.organizationId,
      name: 'e2e-flow',
      isActive: true,
    }),
  );
  // Phase 1 versioning: every flow gets a v1 + both pointers wired.
  const defaultGraph: FlowGraph = {
    nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const v1 = await versionRepo.save(
    versionRepo.create({
      organizationId: org.organizationId,
      flowId: flow.flowId,
      versionNumber: 1,
      data: opts.flowGraph ?? defaultGraph,
      publishedAt: new Date(),
      createdByUserId: seedUser.userId,
    }),
  );
  await flowRepo.update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
  flow.publishedVersionId = v1.flowVersionId;
  flow.draftVersionId = v1.flowVersionId;
  // The Flow entity has no `data` column (graph lives on FlowVersion). Tests
  // and downstream API consumers expect a `data` field on the returned flow,
  // so populate it from the version we just created.
  (flow as Flow & { data?: FlowGraph }).data = v1.data;
  return { org, flow, seedUserId: seedUser.userId };
}

/**
 * Adds a vertex to the flow's currently published FlowVersion's graph in-place.
 * Used by webhook e2e suites that need to bring trigger vertices into the
 * published version (the webhook ingress publish-gate from bug #19 rejects any
 * trigger whose vertex is not present in the published graph).
 *
 * Production code path is POST /flows/:id/publish, which mints a new version;
 * tests can short-circuit that and edit the existing published row directly.
 */
export async function addVertexToPublishedVersion(ds: DataSource, flowId: string, vertex: { id: string; type?: string; componentId?: string }): Promise<void> {
  const flow = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
  if (!flow.publishedVersionId) {
    throw new Error(`Flow ${flowId} has no publishedVersionId — seed it first.`);
  }
  const versionRepo = ds.getRepository(FlowVersion);
  const version = await versionRepo.findOneOrFail({ where: { flowVersionId: flow.publishedVersionId } });
  const data = version.data;
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  if (nodes.some((n) => n.id === vertex.id)) return;
  const newGraph: FlowGraph = {
    ...data,
    nodes: [
      ...nodes,
      {
        id: vertex.id,
        type: vertex.type ?? 'trigger',
        position: { x: 0, y: 0 },
        data: vertex.componentId ? { componentId: vertex.componentId } : {},
      },
    ] as FlowGraph['nodes'],
  };
  await versionRepo.update({ flowVersionId: version.flowVersionId }, { data: newGraph } as unknown as QueryDeepPartialEntity<FlowVersion>);
}

export async function deleteSeededOrg(ds: DataSource, organizationId: string): Promise<void> {
  // Delete in FK order: SecretAccessLog → FlowSecretBindings → FlowRun →
  // FlowVersion → Flow → SecretRefs → RoleMembership (via test user) →
  // Organization → seed users (which `seedOrgAndFlow` minted to author the
  // FlowVersion). The seed users are deleted by email pattern AFTER the
  // FlowVersion they authored is gone.
  //
  // SecretAccessLog.organizationId has no onDelete behavior (unlike its
  // secretRefId FK, which is SET NULL / createForeignKeyConstraints:false) —
  // any secret create/rotate/delete op during the test writes an audit row
  // that FK-locks the Organization row until it's cleared here first.
  await ds.getRepository(SecretAccessLog).delete({ organizationId });
  await ds.getRepository(FlowSecretBinding).createQueryBuilder().delete().where(`"flowId" IN (SELECT "flowId" FROM "flows" WHERE "organizationId" = :organizationId)`, { organizationId }).execute();
  await ds.getRepository(FlowRun).delete({ organizationId });
  // Drop draft/published pointers so flow_versions can be deleted without
  // tripping RESTRICT/CASCADE confusion across the circular Flow ↔ FlowVersion FKs.
  await ds.getRepository(Flow).update({ organizationId }, { publishedVersionId: null, draftVersionId: null });
  await ds.getRepository(FlowVersion).delete({ organizationId });
  await ds.getRepository(Flow).delete({ organizationId });
  await ds.getRepository(SecretRef).delete({ organizationId });
  await ds.getRepository(RoleMembership).delete({ organizationId });
  await ds.getRepository(Organization).delete({ organizationId });
  // Seed users (`seed-%@e2e.test`) accumulate across runs. They're cheap to
  // leave behind (no PII), and reaping them here would race with parallel
  // jest workers that just inserted a flow_version pointing at one of them.
  // Use the standalone `purgeSeedUsers` helper between runs if needed.
}

/**
 * Best-effort: removes any leftover seed users from prior test runs that no
 * longer have FK references. Safe to call once at suite startup, but NOT
 * inside per-suite teardown (parallel-worker race).
 */
export async function purgeSeedUsers(ds: DataSource): Promise<void> {
  await ds
    .query(
      `DELETE FROM users u
       WHERE u."emailOrUserName" LIKE 'seed-%@e2e.test'
         AND NOT EXISTS (SELECT 1 FROM flow_versions fv WHERE fv."createdByUserId" = u."userId")
         AND NOT EXISTS (SELECT 1 FROM flow_runs fr WHERE fr."actorUserId" = u."userId" OR fr."modifiedByUserId" = u."userId")
         AND NOT EXISTS (SELECT 1 FROM role_memberships rm WHERE rm."userId" = u."userId")`,
    )
    .catch(() => {
      // best-effort
    });
}
