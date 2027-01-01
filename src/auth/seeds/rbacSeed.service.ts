import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Permission, Role, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { In, Repository } from 'typeorm';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../services/platformExcludedPermissions.js';

/**
 * Raw-SQL `NULL` for the soft-delete column, used as an upsert value.
 *
 * Every seed upsert carries it so that a row which was soft-deleted out from
 * under the seeder is REVIVED in place instead of (a) crashing the boot on the
 * unique index, because `findOne`/`find` hide soft-deleted rows while the index
 * still counts them, or (b) sitting there invisible to runtime reads while the
 * matrix insists the grant exists.
 *
 * It has to be the `() => string` arm of `QueryDeepPartialEntity` rather than a
 * literal `null`: `deletedDate` is typed `Date | undefined`, so a bare `null`
 * only type-checks behind a cast — and a cast here would be hiding exactly the
 * kind of mismatch that a cast should never hide.
 */
const CLEAR_SOFT_DELETE = (): string => 'NULL';

const ROLE_DEFS: Array<{
  roleENUM: RoleENUM;
  name: string;
  description: string;
}> = [
  {
    roleENUM: RoleENUM.VIEWER,
    name: 'Viewer',
    description: 'Read-only access to flows.',
  },
  {
    roleENUM: RoleENUM.MEMBER,
    name: 'Member',
    description: 'Can read and edit flows.',
  },
  {
    roleENUM: RoleENUM.OPERATOR,
    name: 'Operator',
    description: 'Can read and execute flows.',
  },
  {
    roleENUM: RoleENUM.ADMIN,
    name: 'Admin',
    description: 'Full operational control of an organization.',
  },
  {
    roleENUM: RoleENUM.OWNER,
    name: 'Owner',
    description: 'Owns the organization; can delete it.',
  },
  {
    roleENUM: RoleENUM.PLATFORM_ADMIN,
    name: 'Platform Admin',
    description: 'Cross-organization platform administrator.',
  },
  {
    roleENUM: RoleENUM.SUPER_ADMIN,
    name: 'Super Admin',
    description: 'Bypass-all platform super administrator.',
  },
];

const PERMISSION_DEFS: Array<{
  permissionENUM: PermissionENUM;
  name: string;
  description: string;
}> = [
  {
    permissionENUM: PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
    name: 'Super Admin',
    description: 'Bypass-all permission.',
  },
  {
    permissionENUM: PermissionENUM.PLATFORM_ADMIN,
    name: 'Platform Admin',
    description: 'Cross-org platform admin actions.',
  },
  {
    permissionENUM: PermissionENUM.PLATFORM_IMPERSONATE,
    name: 'Impersonate Org User',
    description: 'Start a time-boxed impersonation session and view the product as another user in their org. Subset of PLATFORM_ADMIN. Writes during impersonation still require per-action elevation.',
  },
  {
    permissionENUM: PermissionENUM.ORGANIZATION_READ,
    name: 'Read Organization',
    description: 'View an organization.',
  },
  {
    permissionENUM: PermissionENUM.ORGANIZATION_UPDATE,
    name: 'Update Organization',
    description: 'Edit organization settings.',
  },
  {
    permissionENUM: PermissionENUM.ORGANIZATION_DELETE,
    name: 'Delete Organization',
    description: 'Delete the organization.',
  },
  {
    permissionENUM: PermissionENUM.FLOW_READ,
    name: 'Read Flow',
    description: 'View flows.',
  },
  {
    permissionENUM: PermissionENUM.FLOW_EDIT,
    name: 'Edit Flow',
    description: 'Create, modify, delete flows.',
  },
  {
    permissionENUM: PermissionENUM.FLOW_EXECUTE,
    name: 'Execute Flow',
    description: 'Run flows.',
  },
  {
    permissionENUM: PermissionENUM.FLOW_PUBLISH,
    name: 'Publish Flow',
    description: 'Publish and revert flow versions.',
  },
  {
    permissionENUM: PermissionENUM.FLOW_DELETE,
    name: 'Delete Flow',
    description: 'Soft-delete a flow.',
  },
  {
    permissionENUM: PermissionENUM.MEMBERSHIP_MANAGE,
    name: 'Manage Memberships',
    description: 'Invite, remove, change roles.',
  },
  {
    permissionENUM: PermissionENUM.SECRET_MANAGE,
    name: 'Manage Secrets',
    description: 'Create, update, delete secrets.',
  },
  {
    permissionENUM: PermissionENUM.TEMPLATE_CREATE_PLATFORM,
    name: 'Create Platform Template',
    description: 'Save a flow as a platform-scoped template visible to every user.',
  },
  {
    permissionENUM: PermissionENUM.TEMPLATE_CREATE_ORG,
    name: 'Create Organization Template',
    description: 'Save a flow as an org-scoped template visible to org members.',
  },
  {
    permissionENUM: PermissionENUM.TEMPLATE_EDIT,
    name: 'Edit Template',
    description: 'Edit / archive / unarchive a template (per-template scope rules apply).',
  },
  {
    permissionENUM: PermissionENUM.TEMPLATE_DELETE,
    name: 'Delete Template',
    description: 'Hard-delete a template (per-template scope rules apply).',
  },
  {
    permissionENUM: PermissionENUM.CATEGORY_MANAGE,
    name: 'Manage Categories',
    description: 'CRUD the platform-global category taxonomy.',
  },
  {
    permissionENUM: PermissionENUM.ASSIST_PLATFORM_CONFIGURE,
    name: 'Configure Platform Assist',
    description: 'Configure platform-wide Assist provider/model/key',
  },
  {
    permissionENUM: PermissionENUM.ASSIST_ORG_CONFIGURE,
    name: 'Configure Organization Assist',
    description: "Configure own org's Assist mode and ORG_KEY config",
  },
  {
    permissionENUM: PermissionENUM.CONNECTOR_MANAGE,
    name: 'Manage Connectors',
    description: 'Create, update, delete connector instances. Equivalent trust level to SECRET_MANAGE.',
  },
  {
    permissionENUM: PermissionENUM.CONNECTOR_APP_CONFIGURE,
    name: 'Configure Connector Apps',
    description: 'Configure platform-wide connector OAuth app credentials (client id/secret, signing secret, redirect URI) via /admin/connector-apps. Secrets stored in Vault; PLATFORM_ADMIN-tier only.',
  },
  {
    permissionENUM: PermissionENUM.DASHBOARD_VIEW,
    name: 'View Dashboard',
    description: 'View the integration dashboard (KPI strip, throughput, connector health, recent alerts, top flows).',
  },
  {
    permissionENUM: PermissionENUM.MANAGE_ORG_VAULT,
    name: 'Manage Org Vault',
    description: "Generate, rotate, and revoke the org's cryptographic vault key. Grants full key-management authority over the org's data encryption. Never granted to platform-level roles.",
  },
  {
    permissionENUM: PermissionENUM.VIEW_ORG_VAULT_STATUS,
    name: 'View Org Vault Status',
    description: "View the org's vault key status, rotation history, and health indicators. Read-only; does not expose key material.",
  },
  {
    permissionENUM: PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT,
    name: 'Submit Pro Service Quote',
    description: 'Submit a pro-service quote request',
  },
  {
    permissionENUM: PermissionENUM.PRO_SERVICE_QUOTE_VIEW,
    name: 'View Pro Service Quote',
    description: 'View own/org pro-service quotes',
  },
  {
    permissionENUM: PermissionENUM.PRO_SERVICE_QUOTE_ADMIN,
    name: 'Admin Pro Service Quotes',
    description: 'Cross-tenant admin for pro-service quotes',
  },
  {
    permissionENUM: PermissionENUM.AGENT_CREATE,
    name: 'Create On-Prem Agents',
    description: 'Create on-prem agents',
  },
  {
    permissionENUM: PermissionENUM.AGENT_READ,
    name: 'View On-Prem Agents',
    description: 'View on-prem agents',
  },
  {
    permissionENUM: PermissionENUM.AGENT_UPDATE,
    name: 'Update On-Prem Agents',
    description: 'Update/revoke/rotate on-prem agents',
  },
  {
    permissionENUM: PermissionENUM.AGENT_DELETE,
    name: 'Delete On-Prem Agents',
    description: 'Delete on-prem agents',
  },
  // Dependency graph — see spec 2026-05-22-org-knowledge-graph-design.md
  {
    permissionENUM: PermissionENUM.ORG_DEPENDENCY_GRAPH_READ,
    name: 'Read Dependency Graph',
    description: "View the org's dependency atlas and the inbound/outbound dependents of a connector instance or secret (powers the destructive-action impact pre-check).",
  },
  {
    permissionENUM: PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN,
    name: 'Administer Dependency Graph',
    description: 'Trigger dependency-graph reconciliation and force-delete a connector instance or secret that still has active dependents (?force=true), bypassing the mutation guard.',
  },
  // Budget management — see spec 2026-05-23-budget-cap-enforcement-design.md
  {
    permissionENUM: PermissionENUM.ORG_BUDGET_MANAGE,
    name: 'Manage Org Budget',
    description: "Set the organization's token budget caps (per-period warning + cutoff thresholds) from the org settings page.",
  },
  // Billing (Stripe self-serve) — Flux Credit Core Workstream C, Task 7. See
  // 2026-07-05-plans-and-billing-C-implementation.md.
  {
    permissionENUM: PermissionENUM.BILLING_MANAGE,
    name: 'Manage Billing',
    description: "View the organization's plan/subscription status and invoice history, buy credit top-ups, open the Stripe Customer Portal, and cancel the subscription.",
  },
  {
    permissionENUM: PermissionENUM.CONSENT_NOTICE_MANAGE,
    name: 'Manage consent notices',
    description: 'Author, publish, version, and audit platform consent/acknowledgement notices.',
  },
  // Flux Credit Core pricing — Task 17b. Normal platform-admin config perms
  // (NOT vault/crypto-class) — intentionally absent from PLATFORM_EXCLUDED_PERMISSIONS.
  {
    permissionENUM: PermissionENUM.FLUX_PRICING_CONFIGURE,
    name: 'Configure Flux Credit Pricing',
    description: 'Author the credit-value peg and tier rate cards, and publish a rate card once its margin readout looks right.',
  },
  {
    permissionENUM: PermissionENUM.FLUX_PRICING_VIEW,
    name: 'View Flux Credit Pricing',
    description: 'View the credit peg, tier-rate margin readouts, and realized-margin reconciliation.',
  },
  // Tier routing — Task 6. Org-scoped policy perms (allowlist + disclosure) for
  // OWNER/ADMIN; platform-wide tier authorship/visibility for PLATFORM_ADMIN.
  {
    permissionENUM: PermissionENUM.PROVIDER_ALLOWLIST_MANAGE,
    name: 'Manage Provider Allowlist',
    description: "Configure own org's tier-routing provider allowlist and model-disclosure flag.",
  },
  {
    permissionENUM: PermissionENUM.TIER_MODEL_DISCLOSE,
    name: 'Disclose Tier Model',
    description: 'Toggle whether org users see the resolved model/provider for a tier, instead of only the tier name.',
  },
  {
    permissionENUM: PermissionENUM.TIER_CONFIGURE,
    name: 'Configure Tier Routing',
    description: 'Author and publish platform-wide tier-version routing (candidates, capability floor, SLA profile).',
  },
  {
    permissionENUM: PermissionENUM.TIER_VIEW,
    name: 'View Tier Routing',
    description: 'View platform-wide tier-version routing definitions.',
  },
  // Virtual MCP servers — Program D (2026-07-13-virtual-mcp-servers-flow-as-tool.md), Task 3.
  {
    permissionENUM: PermissionENUM.MCP_SERVER_READ,
    name: 'Read MCP Servers',
    description: 'View virtual MCP servers and their flow-as-tool exposure config.',
  },
  {
    permissionENUM: PermissionENUM.MCP_SERVER_MANAGE,
    name: 'Manage MCP Servers',
    description: 'Create, update, and delete virtual MCP servers and their flow-as-tool exposure config.',
  },
];

// Permissions in PLATFORM_EXCLUDED_PERMISSIONS MUST NOT be granted to
// platform-level roles (PLATFORM_ADMIN or SUPER_ADMIN). They carry org-scoped
// cryptographic authority — granting them to platform roles would let platform
// actors manipulate per-org vault keys, violating the cryptographic isolation
// model (spec: 2026-05-08-vault-per-org-cryptographic-isolation-design.md §11.4).
// Canonical set lives in auth/services/platformExcludedPermissions.ts so the
// runtime guard (permission-evaluator.ts) enforces the SAME exclusion against
// the SUPER_ADMIN_SUPER_ADMIN wildcard — keeping the two in lockstep structurally
// rather than by comment (closes the ST-RBAC-5 drift gap).

const GRANT_MATRIX: Record<RoleENUM, PermissionENUM[]> = {
  // DASHBOARD_VIEW is granted everywhere FLOW_READ is granted — the dashboard
  // shows aggregate health derived from runs, which is a strict superset of
  // what FLOW_READ already exposes via the runs list endpoint.
  [RoleENUM.VIEWER]: [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ, PermissionENUM.DASHBOARD_VIEW, PermissionENUM.PRO_SERVICE_QUOTE_VIEW],
  // v1: PLATFORM_ADMIN-only template authorship.
  // TEMPLATE_CREATE_ORG / TEMPLATE_EDIT / TEMPLATE_DELETE are intentionally absent
  // from MEMBER/ADMIN/OWNER in v1. The permissions exist in the enum (and
  // TEMPLATE_CREATE_ORG is seeded for PLATFORM_ADMIN) as forward-compat for a v2
  // model that opens template authorship to org users. See §7 of the template spec.
  [RoleENUM.MEMBER]: [
    PermissionENUM.ORGANIZATION_READ,
    PermissionENUM.FLOW_READ,
    PermissionENUM.FLOW_EDIT,
    // Who builds a flow must be able to try it. A published schedule starts runs anyway.
    PermissionENUM.FLOW_EXECUTE,
    PermissionENUM.FLOW_PUBLISH,
    PermissionENUM.FLOW_DELETE,
    PermissionENUM.DASHBOARD_VIEW,
    PermissionENUM.VIEW_ORG_VAULT_STATUS,
    PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT,
    PermissionENUM.PRO_SERVICE_QUOTE_VIEW,
  ],
  [RoleENUM.OPERATOR]: [
    PermissionENUM.ORGANIZATION_READ,
    PermissionENUM.FLOW_READ,
    PermissionENUM.FLOW_EXECUTE,
    PermissionENUM.DASHBOARD_VIEW,
    PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT,
    PermissionENUM.PRO_SERVICE_QUOTE_VIEW,
    PermissionENUM.AGENT_READ,
    PermissionENUM.MCP_SERVER_READ,
  ],
  [RoleENUM.ADMIN]: [
    PermissionENUM.ORGANIZATION_READ,
    PermissionENUM.ORGANIZATION_UPDATE,
    PermissionENUM.FLOW_READ,
    PermissionENUM.FLOW_EDIT,
    PermissionENUM.FLOW_EXECUTE,
    PermissionENUM.FLOW_PUBLISH,
    PermissionENUM.FLOW_DELETE,
    PermissionENUM.MEMBERSHIP_MANAGE,
    PermissionENUM.SECRET_MANAGE,
    PermissionENUM.CONNECTOR_MANAGE,
    PermissionENUM.ASSIST_ORG_CONFIGURE,
    PermissionENUM.DASHBOARD_VIEW,
    PermissionENUM.MANAGE_ORG_VAULT,
    PermissionENUM.VIEW_ORG_VAULT_STATUS,
    PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT,
    PermissionENUM.PRO_SERVICE_QUOTE_VIEW,
    PermissionENUM.AGENT_CREATE,
    PermissionENUM.AGENT_READ,
    PermissionENUM.AGENT_UPDATE,
    PermissionENUM.AGENT_DELETE,
    PermissionENUM.MCP_SERVER_READ,
    PermissionENUM.MCP_SERVER_MANAGE,
    // Org-scoped administrative capabilities. Granted to ADMIN/OWNER per spec; intentionally
    // NOT auto-granted to MEMBER (FLOW_EDIT) — see 2026-05-22-org-knowledge-graph §RBAC and
    // 2026-05-23-budget-cap-enforcement §5.4. The platform-admin budget path is separately gated.
    PermissionENUM.ORG_DEPENDENCY_GRAPH_READ,
    PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN,
    PermissionENUM.ORG_BUDGET_MANAGE,
    PermissionENUM.BILLING_MANAGE,
    PermissionENUM.PROVIDER_ALLOWLIST_MANAGE,
    PermissionENUM.TIER_MODEL_DISCLOSE,
  ],
  [RoleENUM.OWNER]: [
    PermissionENUM.ORGANIZATION_READ,
    PermissionENUM.ORGANIZATION_UPDATE,
    PermissionENUM.ORGANIZATION_DELETE,
    PermissionENUM.FLOW_READ,
    PermissionENUM.FLOW_EDIT,
    PermissionENUM.FLOW_EXECUTE,
    PermissionENUM.FLOW_PUBLISH,
    PermissionENUM.FLOW_DELETE,
    PermissionENUM.MEMBERSHIP_MANAGE,
    PermissionENUM.SECRET_MANAGE,
    PermissionENUM.CONNECTOR_MANAGE,
    PermissionENUM.ASSIST_ORG_CONFIGURE,
    PermissionENUM.DASHBOARD_VIEW,
    PermissionENUM.MANAGE_ORG_VAULT,
    PermissionENUM.VIEW_ORG_VAULT_STATUS,
    PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT,
    PermissionENUM.PRO_SERVICE_QUOTE_VIEW,
    PermissionENUM.AGENT_CREATE,
    PermissionENUM.AGENT_READ,
    PermissionENUM.AGENT_UPDATE,
    PermissionENUM.AGENT_DELETE,
    PermissionENUM.MCP_SERVER_READ,
    PermissionENUM.MCP_SERVER_MANAGE,
    // OWNER is a strict superset of ADMIN — mirror ADMIN's org-scoped admin grants.
    PermissionENUM.ORG_DEPENDENCY_GRAPH_READ,
    PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN,
    PermissionENUM.ORG_BUDGET_MANAGE,
    PermissionENUM.BILLING_MANAGE,
    PermissionENUM.PROVIDER_ALLOWLIST_MANAGE,
    PermissionENUM.TIER_MODEL_DISCLOSE,
  ],
  [RoleENUM.PLATFORM_ADMIN]: [
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.PLATFORM_IMPERSONATE,
    PermissionENUM.ORGANIZATION_READ,
    PermissionENUM.ORGANIZATION_UPDATE,
    PermissionENUM.ORGANIZATION_DELETE,
    PermissionENUM.FLOW_READ,
    PermissionENUM.FLOW_EDIT,
    PermissionENUM.FLOW_EXECUTE,
    PermissionENUM.FLOW_PUBLISH,
    PermissionENUM.FLOW_DELETE,
    PermissionENUM.MEMBERSHIP_MANAGE,
    PermissionENUM.SECRET_MANAGE,
    PermissionENUM.CONNECTOR_MANAGE,
    PermissionENUM.CONNECTOR_APP_CONFIGURE,
    PermissionENUM.TEMPLATE_CREATE_PLATFORM,
    PermissionENUM.TEMPLATE_CREATE_ORG,
    PermissionENUM.TEMPLATE_EDIT,
    PermissionENUM.TEMPLATE_DELETE,
    PermissionENUM.CATEGORY_MANAGE,
    PermissionENUM.ASSIST_PLATFORM_CONFIGURE,
    PermissionENUM.ASSIST_ORG_CONFIGURE,
    PermissionENUM.DASHBOARD_VIEW,
    PermissionENUM.PRO_SERVICE_QUOTE_ADMIN,
    PermissionENUM.AGENT_CREATE,
    PermissionENUM.AGENT_READ,
    PermissionENUM.AGENT_UPDATE,
    PermissionENUM.AGENT_DELETE,
    PermissionENUM.MCP_SERVER_READ,
    PermissionENUM.MCP_SERVER_MANAGE,
    PermissionENUM.CONSENT_NOTICE_MANAGE,
    PermissionENUM.FLUX_PRICING_CONFIGURE,
    PermissionENUM.FLUX_PRICING_VIEW,
    PermissionENUM.TIER_CONFIGURE,
    PermissionENUM.TIER_VIEW,
  ],
  [RoleENUM.SUPER_ADMIN]: Object.values(PermissionENUM).filter((p) => !PLATFORM_EXCLUDED_PERMISSIONS.has(p)),
};

/**
 * Batch size for the per-member `tokenVersion` bump in the revoke transaction.
 * A single `IN (…)` UPDATE binds one parameter per user; the deduped cross-org
 * member fan-out of a populous built-in role (MEMBER/OPERATOR) can approach
 * Postgres's ~65 535 bind-parameter ceiling in one statement, so the increment
 * is issued in chunks of this size. Exported so the unit spec asserts the
 * batching against the real value rather than a copied literal. (M-F3)
 */
export const TOKEN_VERSION_BUMP_CHUNK_SIZE = 1000;

/**
 * Boot-time bootstrapper for the RBAC catalog. It is the SOURCE OF TRUTH for the
 * built-in roles, the permission catalog, and which permissions each built-in
 * role holds — RolesAndPermissionService refuses to modify a role whose
 * `roleENUM` is non-null, so nothing else may write these rows.
 *
 * Source of truth is a two-way claim, which is why every pass below RECONCILES
 * rather than only inserting:
 *
 *   - Every write is an `INSERT … ON CONFLICT` on the enum (or on the
 *     `(roleId, permissionId)` pair). Replicas boot concurrently, and the
 *     previous find-then-save let the loser of that race either crash-loop the
 *     boot on the unique index or, for roles — which had no unique index at all
 *     until AddRolesRoleEnumUniqueIndex1780590000000 — quietly create a second
 *     Role row for the same enum, at which point `findOne({ roleENUM })`
 *     resolves to an arbitrary one of them.
 *   - Conflicts UPDATE rather than DO NOTHING, so name/description drift is
 *     repaired on the next boot and, crucially, a soft-deleted row is REVIVED
 *     (see CLEAR_SOFT_DELETE). A soft-deleted row is invisible to `find()` but
 *     still occupies the unique index, so "insert if absent" could neither see
 *     it nor replace it.
 *   - Grants the matrix no longer contains are REVOKED (soft-deleted). Additive
 *     seeding meant removing a permission from GRANT_MATRIX had no effect on any
 *     database that had already been seeded: the code said revoked, the
 *     deployment stayed granted.
 *
 * Because access tokens bake in their permission list at mint time
 * (accessToken.strategy.ts), a revoke that only touched role_permissions would
 * still be honoured for the remaining lifetime of every outstanding token. Any
 * boot that actually revokes something therefore bumps `tokenVersion` for the
 * affected roles' active members, the same discipline SVC-SEC-001 established
 * for the admin-driven path in RolesAndPermissionService.setRolePermissions —
 * and the soft-delete and that bump commit or roll back TOGETHER in a single
 * transaction (revokeStaleGrantsAndInvalidateTokens), so a crash can never
 * leave a permission revoked in the DB while outstanding tokens still grant it.
 */
@Injectable()
export class RbacSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RbacSeedService.name);

  constructor(
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(Permission)
    private readonly permissionRepo: Repository<Permission>,
    @InjectRepository(RolePermission)
    private readonly rolePermissionRepo: Repository<RolePermission>,
    // RoleMembership + User are read/written ONLY inside the revoke transaction
    // (revokeStaleGrantsAndInvalidateTokens), so they are reached through that
    // transaction's `manager` rather than injected here — matching the svc
    // `this.<leadRepo>.manager.transaction` + `manager.getRepository(...)`
    // convention (e.g. run-artifact.service.ts).
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Order is load-bearing: seedGrants resolves permissions and roles by enum,
    // and relies on the two passes above having already revived any built-in row
    // that was sitting soft-deleted.
    await this.seedPermissions();
    await this.seedRoles();
    await this.seedGrants();
    this.logger.log('RBAC seed complete.');
  }

  private async seedPermissions(): Promise<void> {
    await this.permissionRepo.upsert(
      PERMISSION_DEFS.map((def) => ({ ...def, standardFields: { deletedDate: CLEAR_SOFT_DELETE } })),
      {
        conflictPaths: ['permissionENUM'],
        // Conflicting rows are rewritten only when a column actually differs, so
        // a steady-state boot leaves updatedDate alone across the whole catalog.
        skipUpdateIfNoValuesChanged: true,
      },
    );
  }

  private async seedRoles(): Promise<void> {
    await this.roleRepo.upsert(
      ROLE_DEFS.map((def) => ({ ...def, standardFields: { deletedDate: CLEAR_SOFT_DELETE } })),
      { conflictPaths: ['roleENUM'], skipUpdateIfNoValuesChanged: true },
    );
  }

  private async seedGrants(): Promise<void> {
    const allRoles = await this.roleRepo.find();
    // withDeleted: `permissions."permissionENUM"` is uniquely indexed, so this
    // can surface at most one row per enum and cannot make the lookup ambiguous.
    // It matters for the revoke pass — an existing grant row may point at a
    // permission that was soft-deleted out from under it, and naming that
    // permission in the log is the difference between an actionable warning and
    // a bare uuid. Nothing the matrix requires can be in that state, because
    // seedPermissions has already revived every PERMISSION_DEFS row.
    const allPermissions = await this.permissionRepo.find({ withDeleted: true });
    const permByEnum = new Map(allPermissions.map((p) => [p.permissionENUM, p]));
    const permEnumById = new Map(allPermissions.map((p) => [p.permissionId, p.permissionENUM]));

    // Collected across every role, then revoked + compensated in ONE
    // transaction below (revokeStaleGrantsAndInvalidateTokens). Soft-deleting
    // per role as the loop went (the previous shape) auto-committed each revoke,
    // so a crash before the post-loop tokenVersion bump left the permission
    // revoked in the DB while outstanding tokens still honoured it — and, because
    // a tombstoned grant never re-enters `stale` (it requires deletedDate ==
    // null), no later boot could recover the missing bump. (M-F1)
    const staleGrantIds: string[] = [];
    const rolesWithRevocations = new Set<string>();

    for (const role of allRoles) {
      if (role.roleENUM === null) continue; // custom roles are owned by RolesAndPermissionService
      const required = GRANT_MATRIX[role.roleENUM];
      if (!required) continue;

      const requiredPermissionIds = new Set<string>();
      let unresolvedPermission = false;
      for (const permEnum of required) {
        const perm = permByEnum.get(permEnum);
        if (!perm) {
          // svc-08-F3: warn instead of silently skipping so a missing PERMISSION_DEFS
          // entry is visible at startup rather than only caught by the count assertion.
          this.logger.warn(`seedGrants: PermissionENUM.${permEnum} required by role ${role.roleENUM} has no seeded Permission row — grant skipped. Add it to PERMISSION_DEFS to fix.`);
          unresolvedPermission = true;
          continue;
        }
        requiredPermissionIds.add(perm.permissionId);
      }

      // Read BEFORE the upsert so the two sets below describe the pre-existing
      // state: rows the upsert is about to revive, and rows it will not touch
      // and that therefore no longer belong to this role.
      const existing = await this.rolePermissionRepo.find({ where: { roleId: role.roleId }, withDeleted: true });

      for (const row of existing) {
        if (row.standardFields.deletedDate != null && requiredPermissionIds.has(row.permissionId)) {
          this.logger.log(`seedGrants: restoring soft-deleted grant ${role.roleENUM} -> ${permEnumById.get(row.permissionId) ?? row.permissionId} (GRANT_MATRIX still requires it).`);
        }
      }

      if (requiredPermissionIds.size > 0) {
        // Scalar FK payload: `roleId`/`permissionId` are real persisted columns
        // on RolePermission (declared expressly so this upsert's conflictPaths
        // can resolve), so the desired row is expressible without casting a
        // relation-object graph through `unknown`.
        await this.rolePermissionRepo.upsert(
          [...requiredPermissionIds].map((permissionId) => ({
            roleId: role.roleId,
            permissionId,
            standardFields: { deletedDate: CLEAR_SOFT_DELETE },
          })),
          { conflictPaths: ['roleId', 'permissionId'], skipUpdateIfNoValuesChanged: true },
        );
      }

      if (unresolvedPermission) {
        // Fail SAFE: the desired grant set is incomplete, so "not in the desired
        // set" no longer implies "should be revoked". Skip the revoke pass for
        // this role rather than risk revoking a grant whose permission row just
        // happens to be missing.
        this.logger.warn(`seedGrants: skipping the revoke pass for role ${role.roleENUM} — at least one required permission has no seeded Permission row, so stale grants cannot be identified safely.`);
        continue;
      }

      const stale = existing.filter((row) => row.standardFields.deletedDate == null && !requiredPermissionIds.has(row.permissionId));
      if (stale.length > 0) {
        for (const row of stale) {
          this.logger.warn(`seedGrants: revoking grant ${role.roleENUM} -> ${permEnumById.get(row.permissionId) ?? row.permissionId} — GRANT_MATRIX no longer contains it.`);
        }
        for (const row of stale) staleGrantIds.push(row.rolePermissionId);
        rolesWithRevocations.add(role.roleId);
      }
    }

    await this.revokeStaleGrantsAndInvalidateTokens(staleGrantIds, [...rolesWithRevocations]);
  }

  /**
   * Soft-delete the stale grants AND bump `tokenVersion` for the affected role
   * members as a SINGLE atomic unit.
   *
   * Access tokens bake in their permission list at mint time
   * (accessToken.strategy.ts), so a revoke that only touched role_permissions
   * would still be honoured for the remaining lifetime of every outstanding
   * token unless the members' tokenVersion is bumped in lockstep — the same
   * discipline SVC-SEC-001 established for the admin-driven path in
   * RolesAndPermissionService.setRolePermissions. These used to be a per-role
   * soft-delete (auto-committed inside the loop) followed by a POST-LOOP bump; a
   * crash in that gap left the permission revoked while outstanding tokens still
   * granted it, and — because a soft-deleted grant never re-enters the `stale`
   * set on a later boot — no future boot could recover the missing bump.
   * Wrapping both writes in one transaction means a mid-flight failure rolls the
   * soft-delete back, so the next boot cleanly retries revoke+bump. Users are
   * not signed out — the refresh token survives, so the visible effect is one
   * extra `/auth/refresh_token` round-trip. (M-F1)
   */
  private async revokeStaleGrantsAndInvalidateTokens(staleGrantIds: string[], roleIds: string[]): Promise<void> {
    if (staleGrantIds.length === 0) return;

    // Any injected repo shares the default (writer) manager; start the atomic
    // unit from the one whose write leads the phase. All reads/writes below go
    // through `manager` so they commit or roll back together.
    const invalidatedMemberCount = await this.rolePermissionRepo.manager.transaction(async (manager): Promise<number> => {
      await manager.getRepository(RolePermission).softDelete(staleGrantIds);

      const memberships = await manager.getRepository(RoleMembership).find({
        where: { roleId: In(roleIds), isActive: true },
        select: { userId: true },
        // A built-in role's members span every organization (and, for the
        // platform roles, the NULL-org rows) — enumerating them is the whole
        // point.
        comment: '@cross-org: RBAC seed revocation — built-in role members span every org',
      });
      const userIds = [...new Set(memberships.map((m) => m.userId))];

      // Chunk the IN(userIds) UPDATE so no single statement approaches
      // Postgres's ~65k bind-parameter ceiling. (M-F3)
      const userRepo = manager.getRepository(User);
      for (let i = 0; i < userIds.length; i += TOKEN_VERSION_BUMP_CHUNK_SIZE) {
        await userRepo.increment({ userId: In(userIds.slice(i, i + TOKEN_VERSION_BUMP_CHUNK_SIZE)) }, 'tokenVersion', 1);
      }
      return userIds.length;
    });

    this.logger.warn(`seedGrants: revoked grants on ${roleIds.length} built-in role(s); invalidated outstanding access tokens for ${invalidatedMemberCount} active member(s).`);
  }
}
