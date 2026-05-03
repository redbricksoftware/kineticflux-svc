import { PermissionENUM, RoleENUM } from '@integrationbuilder/shared-dto';
import type { Request } from 'express';
import type { TemplateCaller } from '../services/template.service';

/**
 * Map from RoleENUM to a "characteristic" permission that only that role and
 * above possess in an org context. Used to infer org roles from the JWT's
 * permission entries without needing an extra DB query.
 *
 * ADMIN and OWNER both hold MEMBERSHIP_MANAGE; no lower role does.
 * OWNER exclusively holds ORGANIZATION_DELETE but ADMIN doesn't — however for
 * the ORG_EDIT_ROLES check in templatePermissions.ts (ADMIN | OWNER) we only
 * need a single proxy that covers both.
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
  const userPermissions = req.user.userPermissions ?? [];

  // Index: orgId → Set<PermissionENUM> for O(1) look-up
  const permsByOrg = new Map<string | null, Set<PermissionENUM>>();
  for (const entry of userPermissions) {
    const key = entry.organizationId;
    if (!permsByOrg.has(key)) permsByOrg.set(key, new Set());
    for (const p of entry.permissions ?? []) {
      permsByOrg.get(key)!.add(p);
    }
  }

  const membershipOrgIds = Array.from(permsByOrg.keys()).filter(
    (k): k is string => k !== null,
  );

  return {
    userId,

    hasPlatformPermission(p: PermissionENUM): boolean {
      // Platform grants live on the null-org entry
      return permsByOrg.get(null)?.has(p) ?? false;
    },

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
  };
}
