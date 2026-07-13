import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Permission, Role, RolePermission } from '@kineticflux/shared-dto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../services/platformExcludedPermissions.js';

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
    name: 'ASSIST_PLATFORM_CONFIGURE',
    description: 'Configure platform-wide Assist provider/model/key',
  },
  {
    permissionENUM: PermissionENUM.ASSIST_ORG_CONFIGURE,
    name: 'ASSIST_ORG_CONFIGURE',
    description: "Configure own org's Assist mode and ORG_KEY config",
  },
  {
    permissionENUM: PermissionENUM.CONNECTOR_MANAGE,
    name: 'Manage Connectors',
    description: 'Create, update, delete connector instances. Equivalent trust level to SECRET_MANAGE.',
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

@Injectable()
export class RbacSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RbacSeedService.name);

  constructor(
    @InjectRepository(Role) private readonly roleRepo: Repository<Role>,
    @InjectRepository(Permission)
    private readonly permissionRepo: Repository<Permission>,
    @InjectRepository(RolePermission)
    private readonly rolePermissionRepo: Repository<RolePermission>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.seedPermissions();
    await this.seedRoles();
    await this.seedGrants();
    this.logger.log('RBAC seed complete.');
  }

  private async seedPermissions(): Promise<void> {
    for (const def of PERMISSION_DEFS) {
      const existing = await this.permissionRepo.findOne({
        where: { permissionENUM: def.permissionENUM },
      });
      if (!existing) {
        await this.permissionRepo.save(this.permissionRepo.create(def));
      }
    }
  }

  private async seedRoles(): Promise<void> {
    for (const def of ROLE_DEFS) {
      const existing = await this.roleRepo.findOne({
        where: { roleENUM: def.roleENUM },
      });
      if (!existing) {
        await this.roleRepo.save(this.roleRepo.create(def));
      }
    }
  }

  private async seedGrants(): Promise<void> {
    const allRoles = await this.roleRepo.find();
    const allPermissions = await this.permissionRepo.find();
    const permByEnum = new Map(allPermissions.map((p) => [p.permissionENUM, p]));

    for (const role of allRoles) {
      if (role.roleENUM === null) continue; // skip future custom roles
      const required = GRANT_MATRIX[role.roleENUM];
      if (!required) continue;

      for (const permEnum of required) {
        const perm = permByEnum.get(permEnum);
        if (!perm) {
          // svc-08-F3: warn instead of silently skipping so a missing PERMISSION_DEFS
          // entry is visible at startup rather than only caught by the count assertion.
          this.logger.warn(`seedGrants: PermissionENUM.${permEnum} required by role ${role.roleENUM} has no seeded Permission row — grant skipped. Add it to PERMISSION_DEFS to fix.`);
          continue;
        }

        // Upsert on (roleId, permissionId) — matches the DB unique constraint
        // UQ_role_permissions_role_permission. DO NOTHING on conflict means
        // duplicate seeds are safe even if the findOne-guard is bypassed under
        // concurrent boot or test reruns.
        // The populated Relation<T> objects don't structurally satisfy
        // QueryDeepPartialEntity<RolePermission> (the Relation<T> brand differs from the
        // bare entity type), but at runtime TypeORM serializes each relation to its FK
        // column — exactly what conflictPaths:['roleId','permissionId'] targets.
        await this.rolePermissionRepo.upsert({ role, permission: perm } as unknown as QueryDeepPartialEntity<RolePermission>, {
          conflictPaths: ['roleId', 'permissionId'],
          skipUpdateIfNoValuesChanged: true,
        });
      }
    }
  }
}
