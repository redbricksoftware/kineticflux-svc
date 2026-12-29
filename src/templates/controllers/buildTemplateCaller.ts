import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { type ActingRequest, actingUserOf } from '../../auth/services/permission-evaluator.js';
import { mayEditFlowsOf } from '../../flows/services/flowSecretsForReaders.js';
import type { TemplateCaller } from '../services/template.service.js';

/**
 * KNOWN-LIMITATION proxy from RoleENUM to a characteristic permission.
 *
 * ⚠️ This is NOT a true role check. It returns true when the caller holds the
 * proxy permission for the requested role — which is correct for the only
 * current caller (`canEditTemplate` querying `[ADMIN, OWNER]`, both of which
 * uniquely hold `MEMBERSHIP_MANAGE` per the seeded grant matrix in
 * `svc/src/auth/seeds/rbacSeed.service.ts`).
 *
 * For the lower roles the mapping is loose: `FLOW_EDIT` is held by ADMIN +
 * OWNER as well, so `hasOrgRole(orgId, [MEMBER])` returns true for an ADMIN.
 * That is the "is at least MEMBER" semantic, not "is exactly a MEMBER".
 *
 * If a future caller passes any role outside `[ADMIN, OWNER]`, audit the
 * mapping for that role first and confirm the semantic matches the caller's
 * intent — OR refactor this helper to load the user's RoleMembership rows
 * (extra DB query) for a true role check.
 *
 * If `MEMBERSHIP_MANAGE` is ever granted to a lower role in
 * `rbacSeed.service.ts`, the `[ADMIN, OWNER]` proxy here breaks silently —
 * grep for `ROLE_TO_ORG_PERMISSION` when changing the grant matrix.
 */
const ROLE_TO_ORG_PERMISSION: Partial<Record<RoleENUM, PermissionENUM>> = {
  [RoleENUM.OWNER]: PermissionENUM.MEMBERSHIP_MANAGE,
  [RoleENUM.ADMIN]: PermissionENUM.MEMBERSHIP_MANAGE,
  [RoleENUM.OPERATOR]: PermissionENUM.FLOW_EXECUTE,
  [RoleENUM.MEMBER]: PermissionENUM.FLOW_EDIT,
  [RoleENUM.VIEWER]: PermissionENUM.ORGANIZATION_READ,
};

export type AuthedRequest = Request & {
  user: {
    sub: string;
    userPermissions?: Array<{
      organizationId: string | null;
      permissions: PermissionENUM[];
    }>;
  };
};

/**
 * Build a TemplateCaller from the validated JWT payload already attached to
 * the request by AccessTokenGuard/AccessTokenStrategy.
 *
 * - No DB call required — all data lives in the JWT's userPermissions array.
 * - hasPlatformPermission: checks entries where organizationId === null.
 * - hasOrgRole: approximates role by checking a characteristic permission
 *   for that role/org combo (e.g. MEMBERSHIP_MANAGE → ADMIN or OWNER).
 * - membershipOrgIds: all non-null orgIds present in userPermissions.
 */
export function buildTemplateCaller(req: AuthedRequest): TemplateCaller {
  const userId = req.user.sub;
  // During impersonation the rights of the target, as for the guard; what is done is recorded under `userId` (svc-1003-02).
  const acting = actingUserOf(req as ActingRequest);
  const userPermissions = acting?.userPermissions ?? [];

  // Index: orgId → Set<PermissionENUM> for O(1) look-up
  const permsByOrg = new Map<string | null, Set<PermissionENUM>>();
  for (const entry of userPermissions) {
    const key = entry.organizationId;
    if (!permsByOrg.has(key)) permsByOrg.set(key, new Set());
    for (const p of entry.permissions ?? []) {
      permsByOrg.get(key)!.add(p);
    }
  }

  const membershipOrgIds = Array.from(permsByOrg.keys()).filter((k): k is string => k !== null);

  return {
    userId,
    actingUserId: acting?.sub ?? userId,

    hasPlatformPermission(p: PermissionENUM): boolean {
      // Platform grants live on the null-org entry
      return permsByOrg.get(null)?.has(p) ?? false;
    },

    /**
     * Returns true when the caller holds the proxy permission for ANY of the
     * supplied roles in the given org. See ROLE_TO_ORG_PERMISSION above for
     * the limitation — this is reliable today only for `[ADMIN, OWNER]`.
     * Always returns true for PLATFORM_ADMIN (short-circuit at top).
     */
    hasOrgRole(orgId: string, roles: RoleENUM[]): boolean {
      // Platform-admin short circuit
      if (permsByOrg.get(null)?.has(PermissionENUM.PLATFORM_ADMIN)) return true;

      const orgPerms = permsByOrg.get(orgId);
      if (!orgPerms) return false;

      for (const role of roles) {
        const proxyPerm = ROLE_TO_ORG_PERMISSION[role];
        if (proxyPerm && orgPerms.has(proxyPerm)) return true;
      }
      return false;
    },

    membershipOrgIds,

    mayEditFlowsOf: (orgId) => mayEditFlowsOf(req, orgId),
  };
}
