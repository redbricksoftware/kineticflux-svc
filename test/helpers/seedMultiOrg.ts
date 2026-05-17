/**
 * seedMultiOrg — multi-org seed helper for the Platform Admin e2e suite.
 *
 * Seeds:
 *   - 3 orgs
 *   - 2 flows per org (each with a published v1 FlowVersion)
 *   - 1 FAILED FlowRun per org (direct INSERT — no BullMQ worker involvement)
 *   - 1 PLATFORM_ADMIN user (platform-level JWT, organizationId: null)
 *   - 1 org-scoped admin user in org #1 (regular ADMIN, org-scoped JWT)
 *
 * The PLATFORM_ADMIN role and PermissionENUM.PLATFORM_ADMIN permission are
 * seeded by RbacSeedService (OnApplicationBootstrap) before any test runs.
 * This helper relies on those rows being present and does NOT re-create them.
 *
 * Cleanup deletes in reverse FK order. Queries on tenant-scoped tables that
 * use DELETE-by-PK (no organizationId predicate) are annotated with a
 * cross-org comment so the MissingOrgFilterGuard dev interceptor ignores them.
 */
import { JwtService } from '@nestjs/jwt';
import {
  Flow,
  FlowRun,
  FlowVersion,
  Organization,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  User,
} from '@kineticflux/shared-dto';
import { DataSource, Repository } from 'typeorm';
import { type FlowGraph } from '@kineticflux/shared-dto';
import { bootstrapPlatformUser, bootstrapTestUser, BootstrappedUser } from './authBootstrap';

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface SeededOrg {
  organizationId: string;
  name: string;
  slug: string;
}

export interface SeededMultiOrg {
  /** The 3 seeded orgs in insertion order. */
  orgs: [SeededOrg, SeededOrg, SeededOrg];
  /** 2 flowIds per orgId. */
  flowsByOrg: Record<string, string[]>;
  /** 1 failed flowRunId per orgId. */
  failedRunsByOrg: Record<string, string>;
  /** Platform-level user with PLATFORM_ADMIN JWT (organizationId: null). */
  platformAdmin: { userId: string; accessToken: string };
  /** Org-scoped admin user in orgs[0]. */
  orgAdmin: { userId: string; orgId: string; accessToken: string };
  /** Tears down all seeded rows in safe FK order. */
  cleanup(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const EMPTY_GRAPH: FlowGraph = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

const JWT_SECRET = process.env.JWT_ACCESS_SECRET ?? 'e2e-access-secret-with-enough-entropy-for-prod-check';

// ---------------------------------------------------------------------------
// Helper: seed a single org
// ---------------------------------------------------------------------------

async function seedOrg(orgRepo: Repository<Organization>, index: number, stamp: string): Promise<Organization> {
  return orgRepo.save(
    orgRepo.create({
      name: `e2e-platform-org-${index}-${stamp}`,
      slug: `e2e-p-${index}-${stamp}`,
      isActive: true,
      runsMaxConcurrent: 5,
      runsPriorityTier: RunPriorityTierENUM.DEFAULT,
    }),
  );
}

// ---------------------------------------------------------------------------
// Helper: seed a seed user owned by this module (for FlowVersion.createdByUserId)
// ---------------------------------------------------------------------------

async function seedSeedUser(userRepo: Repository<User>, stamp: string, index: number): Promise<User> {
  return userRepo.save(
    userRepo.create({
      emailOrUserName: `seed-platform-${index}-${stamp}@e2e.test`,
      name: `seed-platform-${index}-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );
}

// ---------------------------------------------------------------------------
// Helper: seed 2 flows (each with published v1 FlowVersion) for one org
// ---------------------------------------------------------------------------

async function seedFlowsForOrg(
  ds: DataSource,
  org: Organization,
  seedUserId: string,
  stamp: string,
): Promise<string[]> {
  const flowRepo: Repository<Flow> = ds.getRepository(Flow);
  const versionRepo: Repository<FlowVersion> = ds.getRepository(FlowVersion);

  const flowIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const flow = await flowRepo.save(
      flowRepo.create({
        organizationId: org.organizationId,
        name: `e2e-platform-flow-${i}-${stamp}`,
        isActive: true,
      }),
    );
    const v1 = await versionRepo.save(
      versionRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        versionNumber: 1,
        data: EMPTY_GRAPH,
        publishedAt: new Date(),
        createdByUserId: seedUserId,
      }),
    );
    await flowRepo.update(
      { flowId: flow.flowId },
      { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId },
    );
    flowIds.push(flow.flowId);
  }
  return flowIds;
}

// ---------------------------------------------------------------------------
// Helper: seed a FAILED FlowRun for the first flow of an org (direct INSERT)
// ---------------------------------------------------------------------------

async function seedFailedRun(ds: DataSource, org: Organization, flowId: string): Promise<FlowRun> {
  const runRepo: Repository<FlowRun> = ds.getRepository(FlowRun);
  const now = new Date();
  return runRepo.save(
    runRepo.create({
      organizationId: org.organizationId,
      flowId,
      status: RunStatusENUM.FAILED,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 3,
      autoRetry: true,
      inputs: {},
      flowSnapshot: EMPTY_GRAPH,
      error: { type: 'E2E_SEED', message: 'seeded failed run for platform e2e' },
      startedAt: new Date(now.getTime() - 60_000),
      finishedAt: now,
      parentFlowRunId: null,
      triggerId: null,
      actorUserId: null,
      workerId: null,
      result: null,
      vertexConfigHashes: null,
      seedOutputs: null,
      timeoutSeconds: null,
      heartbeatAt: null,
      enqueueNonce: null,
      targetVertexId: null,
    }),
  );
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export async function seedMultiOrg(ds: DataSource, jwt: JwtService): Promise<SeededMultiOrg> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const orgRepo: Repository<Organization> = ds.getRepository(Organization);
  const userRepo: Repository<User> = ds.getRepository(User);

  // 1. Seed 3 orgs.
  const [org1, org2, org3] = await Promise.all([
    seedOrg(orgRepo, 1, stamp),
    seedOrg(orgRepo, 2, stamp),
    seedOrg(orgRepo, 3, stamp),
  ]);
  const allOrgs: [Organization, Organization, Organization] = [org1, org2, org3];

  // 2. Seed one seed user per org (needed as FlowVersion.createdByUserId FK).
  const [seedUser1, seedUser2, seedUser3] = await Promise.all([
    seedSeedUser(userRepo, stamp, 1),
    seedSeedUser(userRepo, stamp, 2),
    seedSeedUser(userRepo, stamp, 3),
  ]);
  const seedUsers = [seedUser1, seedUser2, seedUser3];

  // 3. Seed 2 flows per org.
  const flowsByOrg: Record<string, string[]> = {};
  for (let i = 0; i < allOrgs.length; i++) {
    flowsByOrg[allOrgs[i].organizationId] = await seedFlowsForOrg(ds, allOrgs[i], seedUsers[i].userId, stamp);
  }

  // 4. Seed 1 FAILED FlowRun per org (using first flow of each org).
  const failedRunsByOrg: Record<string, string> = {};
  for (const org of allOrgs) {
    const flowId = flowsByOrg[org.organizationId][0];
    const run = await seedFailedRun(ds, org, flowId);
    failedRunsByOrg[org.organizationId] = run.flowRunId;
  }

  // 5. Seed platform admin user. PlatformAdminGuard (Task 8) reads a platform-level
  // RoleMembership from the DB (organizationId IS NULL, role.roleENUM IN
  // PLATFORM_ADMIN/SUPER_ADMIN). bootstrapPlatformUser only mints a JWT — we
  // also need the membership row for the guard's findOne to succeed.
  const platformBootstrap: BootstrappedUser = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
  const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
  const platformMembership = await ds.getRepository(RoleMembership).save(
    ds.getRepository(RoleMembership).create({
      userId: platformBootstrap.user.userId,
      organizationId: null,
      roleId: platformRole.roleId,
      isActive: true,
    }),
  );

  // 6. Seed org-scoped admin user in org #1.
  const orgBootstrap: BootstrappedUser = await bootstrapTestUser(
    ds,
    org1.organizationId,
    jwt,
    [PermissionENUM.ORGANIZATION_READ, PermissionENUM.ORGANIZATION_UPDATE],
    RoleENUM.ADMIN,
  );

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  async function cleanup(): Promise<void> {
    // Delete in reverse FK order.

    // flow_runs (tenant-scoped by orgId — safe DELETE with org predicate)
    for (const org of allOrgs) {
      await ds.getRepository(FlowRun).delete({ organizationId: org.organizationId });
    }

    // Null out flow pointers before deleting versions (circular FK guard).
    for (const org of allOrgs) {
      await ds.getRepository(Flow).update({ organizationId: org.organizationId }, { publishedVersionId: null, draftVersionId: null });
    }

    // flow_versions (tenant-scoped)
    for (const org of allOrgs) {
      await ds.getRepository(FlowVersion).delete({ organizationId: org.organizationId });
    }

    // flows (tenant-scoped)
    for (const org of allOrgs) {
      await ds.getRepository(Flow).delete({ organizationId: org.organizationId });
    }

    // role_memberships for platform admin (platform-level, organizationId IS NULL)
    await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });

    // role_memberships for org admin (org-scoped)
    if (orgBootstrap.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: orgBootstrap.roleMembershipId });
    }

    // remaining org-scoped role_memberships (any others created for the orgs)
    for (const org of allOrgs) {
      await ds.getRepository(RoleMembership).delete({ organizationId: org.organizationId });
    }

    // organizations
    for (const org of allOrgs) {
      await ds.getRepository(Organization).delete({ organizationId: org.organizationId });
    }

    // bootstrapped users (platform admin, org admin, seed users)
    for (const u of [platformBootstrap.user, orgBootstrap.user, ...seedUsers]) {
      await ds.getRepository(User).delete({ userId: u.userId });
    }
  }

  return {
    orgs: [
      { organizationId: org1.organizationId, name: org1.name, slug: org1.slug },
      { organizationId: org2.organizationId, name: org2.name, slug: org2.slug },
      { organizationId: org3.organizationId, name: org3.name, slug: org3.slug },
    ],
    flowsByOrg,
    failedRunsByOrg,
    platformAdmin: {
      userId: platformBootstrap.user.userId,
      accessToken: platformBootstrap.accessToken,
    },
    orgAdmin: {
      userId: orgBootstrap.user.userId,
      orgId: org1.organizationId,
      accessToken: orgBootstrap.accessToken,
    },
    cleanup,
  };
}
