import { PermissionENUM } from '@kineticflux/shared-dto';
import { PLATFORM_EXCLUDED_PERMISSIONS } from './platformExcludedPermissions.js';

export interface UserPermissionEntry {
  organizationId: string | null;
  permissions: PermissionENUM[];
}

export interface EvaluatedUser {
  sub: string;
  userPermissions?: UserPermissionEntry[];
}

export interface EvaluateOptions {
  requireAny?: PermissionENUM[];
  requireAll?: PermissionENUM[];
}

// Permissions the `SUPER_ADMIN_SUPER_ADMIN` wildcard must NOT auto-satisfy.
// Single source of truth shared with `rbacSeed.service.ts` (which excludes the
// same set from the SUPER_ADMIN grant table) — see `platformExcludedPermissions.ts`.
// The seed exclusion alone was runtime-ineffective: the wildcard short-circuit
// returned `true` BEFORE the per-permission check, so super-admin still passed
// `@RequirePermissions(MANAGE_ORG_VAULT)`. Honoring this set here closes that
// hole; a genuine org OWNER/ADMIN still passes via their real org-scoped grant.
const WILDCARD_EXEMPT_PERMISSIONS = PLATFORM_EXCLUDED_PERMISSIONS;

/**
 * Evaluate whether `user` holds the required permissions when acting in
 * the scope of `organizationId`. Platform-scoped entries (`organizationId:
 * null`) apply to every org. `SUPER_ADMIN_SUPER_ADMIN` short-circuits to
 * true — EXCEPT when the route requires a `WILDCARD_EXEMPT_PERMISSIONS` perm,
 * which super-admin must hold via a real grant (it never does — see seed).
 *
 * Pure: no DI, no IO. Called both by `PermissionsRESTGuard` (org from
 * URL path) and `McpToolDispatcher` (org from JSON-RPC input arg).
 */
export function evaluateUserPermissions(user: EvaluatedUser, organizationId: string | null, opts: EvaluateOptions): boolean {
  const entries = user.userPermissions ?? [];
  const requireAny = opts.requireAny ?? [];
  const requireAll = opts.requireAll ?? [];

  // Single pass without intermediate filter/flatMap array allocations.
  const touchesExemptPermission = requireAny.some((p) => WILDCARD_EXEMPT_PERMISSIONS.has(p)) || requireAll.some((p) => WILDCARD_EXEMPT_PERMISSIONS.has(p));
  const needsAny = requireAny.length > 0;
  const needsAll = requireAll.length > 0;
  let anyOk = !needsAny;
  let matchedAll = 0;
  const allSeen = needsAll ? new Set<PermissionENUM>() : null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.organizationId !== null && (organizationId === null || entry.organizationId !== organizationId)) continue;
    const perms = entry.permissions;
    if (!perms) continue;
    for (let j = 0; j < perms.length; j++) {
      const p = perms[j]!;
      if (!touchesExemptPermission && p === PermissionENUM.SUPER_ADMIN_SUPER_ADMIN) return true;
      if (!anyOk && requireAny.includes(p)) anyOk = true;
      if (allSeen && !allSeen.has(p) && requireAll.includes(p)) {
        allSeen.add(p);
        matchedAll++;
      }
    }
  }

  if (!needsAny && !needsAll) return false;
  return anyOk && (!needsAll || matchedAll === requireAll.length);
}

/** The request fields that say who acts: during impersonation the target, not the administrator. */
export interface ActingRequest {
  user?: EvaluatedUser;
  impersonation?: { effectiveUserId: string; effectiveUserPermissions: UserPermissionEntry[] } | null;
}

export function actingUserOf<U extends EvaluatedUser>(request: ActingRequest & { user?: U }): U | EvaluatedUser | undefined {
  return request.impersonation ? { sub: request.impersonation.effectiveUserId, userPermissions: request.impersonation.effectiveUserPermissions } : request.user;
}
