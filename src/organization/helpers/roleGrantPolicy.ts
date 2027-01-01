import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { EntityManager, IsNull } from 'typeorm';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../../auth/services/platformExcludedPermissions.js';

export const ONLY_AN_OWNER_REASON = 'only_an_owner_manages_owners';

export const PLATFORM_ROLES: ReadonlySet<RoleENUM> = new Set([RoleENUM.PLATFORM_ADMIN, RoleENUM.SUPER_ADMIN]);

export const ORGANIZATION_INVITE_ROLES: readonly RoleENUM[] = [RoleENUM.OWNER, RoleENUM.ADMIN, RoleENUM.OPERATOR, RoleENUM.MEMBER, RoleENUM.VIEWER];

/**
 * SVC-SEC-002 — vault crypto-AUTHORITY permissions that a caller whose
 * MEMBERSHIP_MANAGE is PLATFORM-derived (a null-org membership that the
 * permission-evaluator applies to EVERY org) must never confer on anyone,
 * cross-org, through a role grant.
 *
 * Derived from `PLATFORM_EXCLUDED_PERMISSIONS` minus the read-only
 * `VIEW_ORG_VAULT_STATUS` granted to baseline MEMBER.
 */
export const PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS: ReadonlySet<PermissionENUM> = new Set([...PLATFORM_EXCLUDED_PERMISSIONS].filter((p) => p !== PermissionENUM.VIEW_ORG_VAULT_STATUS));

/**
 * The set of `PermissionENUM`s a role's seeded grants confer, read from the
 * eager-loaded `role.rolePermissions[].permission` relation.
 */
export function rolePermissionEnums(role: Role | null | undefined): Set<PermissionENUM> {
  const out = new Set<PermissionENUM>();
  for (const rp of role?.rolePermissions ?? []) {
    const pe = rp?.permission?.permissionENUM;
    if (pe) out.add(pe);
  }
  return out;
}

/** Whether a role is one that platform staff may not grant (SVC-SEC-002). */
export function confersVaultAuthority(role: Role): boolean {
  return [...rolePermissionEnums(role)].some((p) => PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS.has(p));
}

export interface OrgAuthority {
  isOwner: boolean;
  permissions: Set<PermissionENUM>;
}

/**
 * What the user's active memberships of THIS org confer. A null-org platform
 * membership is left out, so platform-derived authority is NOT treated as genuine
 * org authority (the whole point of SVC-SEC-002). Read from the primary.
 */
export async function authorityIn(em: EntityManager, userId: string, organizationId: string): Promise<OrgAuthority> {
  const memberships = await em.find(RoleMembership, {
    where: { userId, organizationId, isActive: true },
    relations: { role: { rolePermissions: { permission: true } } },
  });
  return {
    isOwner: memberships.some((m) => m.role?.roleENUM === RoleENUM.OWNER),
    permissions: new Set(memberships.flatMap((m) => [...rolePermissionEnums(m.role)])),
  };
}

/**
 * What the user's active null-org (platform) memberships confer. Read from the primary.
 */
export async function platformPermissionsOf(em: EntityManager, userId: string): Promise<Set<PermissionENUM>> {
  const memberships = await em.find(RoleMembership, {
    where: { userId, organizationId: IsNull(), isActive: true },
    relations: { role: { rolePermissions: { permission: true } } },
  });
  return new Set(memberships.flatMap((m) => [...rolePermissionEnums(m.role)]));
}

/** From the primary, like `authorityIn`. */
export async function isPlatformStaff(em: EntityManager, userId: string): Promise<boolean> {
  return (await em.findOne(RoleMembership, { where: { userId, organizationId: IsNull(), isActive: true } })) !== null;
}

export type RoleGrantDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: string;
      blockedPermissions: PermissionENUM[];
      message: string;
    };

export interface EvaluateRoleGrantInput {
  em: EntityManager;
  organizationId: string;
  actorUserId: string;
  actingUserId: string;
  role: Role;
  targetUserId: string | null;
  /**
   * When true, verify that the granting user still exists, is active, and
   * holds MEMBERSHIP_MANAGE either directly in the org or via an active
   * platform membership. Used when re-checking an inviter at accept time or
   * when computing invitation validity / grantable roles.
   */
  requireLiveGrantor?: boolean;
}

/**
 * Single shared role-grant policy for both `MembershipService` and
 * `OrganizationInvitationService`. Never copy this logic elsewhere.
 */
export async function evaluateRoleGrant(input: EvaluateRoleGrantInput): Promise<RoleGrantDecision> {
  const { em, organizationId, actorUserId, actingUserId, role, targetUserId, requireLiveGrantor = false } = input;
  const allConferred = rolePermissionEnums(role);
  if (allConferred.size === 0) {
    return {
      allowed: false,
      reason: 'empty_role_permissions_relation',
      blockedPermissions: [],
      message: `Role ${role.roleENUM ?? role.roleId} loaded with an empty or absent rolePermissions relation — cannot verify role permissions, so the grant is rejected (SVC-SEC-002 fail-closed).`,
    };
  }

  const conferredForbidden = [...allConferred].filter((p) => PLATFORM_DERIVED_FORBIDDEN_PERMISSIONS.has(p));

  // The session of an impersonation ends; a role that staff gave themselves or each other in it would stay.
  if (actingUserId !== actorUserId && conferredForbidden.length > 0 && targetUserId !== null && (targetUserId === actorUserId || (await isPlatformStaff(em, targetUserId)))) {
    return {
      allowed: false,
      reason: 'staff_account_during_impersonation',
      blockedPermissions: conferredForbidden,
      message: `You cannot give platform staff the role ${role.roleENUM ?? role.name} while you act as somebody else.`,
    };
  }

  if (requireLiveGrantor) {
    const grantor = await em.findOne(User, { where: { userId: actingUserId } });
    if (!grantor?.isAccountActive) {
      return {
        allowed: false,
        reason: 'inviter_inactive',
        blockedPermissions: [],
        message: 'This invitation is no longer valid. Ask for a new one.',
      };
    }
  }

  const actor = await authorityIn(em, actingUserId, organizationId);
  if (actor.permissions.has(PermissionENUM.MEMBERSHIP_MANAGE)) {
    const beyond = [...allConferred].filter((p) => !actor.permissions.has(p));
    if (beyond.length === 0 && (role.roleENUM !== RoleENUM.OWNER || actor.isOwner)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: beyond.length > 0 ? 'beyond_own_permissions' : ONLY_AN_OWNER_REASON,
      blockedPermissions: beyond,
      message: role.roleENUM === RoleENUM.OWNER ? 'Only an owner of the organization can make somebody an owner.' : `You cannot give somebody the role ${role.roleENUM ?? role.name}, because it allows more than your own role.`,
    };
  }

  if (requireLiveGrantor) {
    const platformPerms = await platformPermissionsOf(em, actingUserId);
    if (!platformPerms.has(PermissionENUM.MEMBERSHIP_MANAGE)) {
      return {
        allowed: false,
        reason: 'inviter_lost_authority',
        blockedPermissions: [],
        message: 'This invitation is no longer valid. Ask for a new one.',
      };
    }
  }

  if (conferredForbidden.length === 0) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: 'platform_derived_cross_org_vault_role',
    blockedPermissions: conferredForbidden,
    message:
      `Role ${role.roleENUM ?? role.roleId} confers organization vault-key authority (${conferredForbidden.join(', ')}) and cannot be granted by a platform-derived membership manager in another organization (SVC-SEC-002). ` +
      `Platform operators must use time-boxed, audited PLATFORM_IMPERSONATE for cross-org work.`,
  };
}

/**
 * Returns the org-scoped roleENUMs that `actingUserId` is currently allowed to
 * grant inside `organizationId`, derived straight from `evaluateRoleGrant`.
 */
export async function grantableOrgRoles(em: EntityManager, actingUserId: string, organizationId: string, roles: readonly Role[]): Promise<RoleENUM[]> {
  const allowed: RoleENUM[] = [];
  for (const role of roles) {
    if (!role.roleENUM || PLATFORM_ROLES.has(role.roleENUM)) continue;
    const decision = await evaluateRoleGrant({
      em,
      organizationId,
      actorUserId: actingUserId,
      actingUserId,
      role,
      targetUserId: null,
      requireLiveGrantor: true,
    });
    if (decision.allowed) allowed.push(role.roleENUM);
  }
  return allowed;
}
