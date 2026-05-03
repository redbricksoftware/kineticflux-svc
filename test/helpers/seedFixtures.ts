import {
  Flow,
  type FlowGraph,
  FlowRun,
  FlowSecretBinding,
  Organization,
  RoleMembership,
  RunPriorityTierENUM,
  SecretRef,
} from '@integrationbuilder/shared-dto';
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

export async function seedOrgAndFlow(
  ds: DataSource,
  opts: { tier?: RunPriorityTierENUM; flowGraph?: FlowGraph } = {},
): Promise<SeededFixture> {
  const orgRepo: Repository<Organization> = ds.getRepository(Organization);
  const flowRepo: Repository<Flow> = ds.getRepository(Flow);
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
  const flow = await flowRepo.save(
    flowRepo.create({
      organizationId: org.organizationId,
      name: 'e2e-flow',
      data: opts.flowGraph ?? {
        nodes: [{ id: 'v1', type: 'echo', position: { x: 0, y: 0 }, data: {} }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      isActive: true,
    }),
  );
  return { org, flow };
}

export async function deleteSeededOrg(
  ds: DataSource,
  organizationId: string,
): Promise<void> {
  // Delete in FK order: FlowSecretBindings → FlowRun → Flow → SecretRefs →
  // RoleMembership (via test user) → Organization. RoleMembership and User
  // are deleted in authBootstrap's afterEach; here we own the rest.
  // Bindings cascade-delete with Flow but we issue an explicit DELETE first
  // for clarity in case the DB FK is ever loosened.
  await ds
    .getRepository(FlowSecretBinding)
    .createQueryBuilder()
    .delete()
    .where(
      `flowId IN (SELECT "flowId" FROM "Flows" WHERE "organizationId" = :organizationId)`,
      { organizationId },
    )
    .execute();
  await ds.getRepository(FlowRun).delete({ organizationId });
  await ds.getRepository(Flow).delete({ organizationId });
  await ds.getRepository(SecretRef).delete({ organizationId });
  // Delete any role memberships in this org (e.g. test users) before the org row.
  await ds.getRepository(RoleMembership).delete({ organizationId });
  await ds.getRepository(Organization).delete({ organizationId });
}
