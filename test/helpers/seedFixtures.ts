import { Flow, type FlowGraph, FlowRun, FlowSecretBinding, FlowVersion, Organization, RoleMembership, RunPriorityTierENUM, SecretRef, User } from '@kineticflux/shared-dto';
import { DataSource, Repository } from 'typeorm';

export const EMPTY_FLOW_GRAPH: FlowGraph = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

export interface SeededFixture {
  org: Organization;
  flow: Flow;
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
  // FlowVersion.createdByUserId is non-null. Reuse any existing user;
  // tests that create their own user before seeding will see this row exist.
  // FlowVersion.createdByUserId is non-null. Reuse any existing user; the
  // FK doesn't actually need a "real" person for the e2e — any uuid that
  // points at a valid users row is fine.
  let seedUser = await userRepo.findOne({ where: {} });
  if (!seedUser) {
    seedUser = await userRepo.save(userRepo.create({ email: `seed-${stamp}@e2e.test`, firstName: 'Seed', lastName: 'User', isActive: true }));
  }
  const flow = await flowRepo.save(
    flowRepo.create({
      organizationId: org.organizationId,
      name: 'e2e-flow',
      isActive: true,
    }),
  );
  // Phase 1 versioning: every flow gets a v1 + both pointers wired.
  const v1 = await versionRepo.save(
    versionRepo.create({
      organizationId: org.organizationId,
      flowId: flow.flowId,
      versionNumber: 1,
      data: opts.flowGraph ?? {
        nodes: [{ id: 'v1', type: 'echo', position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      publishedAt: new Date(),
      createdByUserId: seedUser.userId,
    }),
  );
  await flowRepo.update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
  flow.publishedVersionId = v1.flowVersionId;
  flow.draftVersionId = v1.flowVersionId;
  return { org, flow };
}

export async function deleteSeededOrg(ds: DataSource, organizationId: string): Promise<void> {
  // Delete in FK order: FlowSecretBindings → FlowRun → FlowVersion → Flow →
  // SecretRefs → RoleMembership (via test user) → Organization.
  // RoleMembership and User are deleted in authBootstrap's afterEach.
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
}
