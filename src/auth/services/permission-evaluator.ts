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
  // O(entries × perms) per gated request, intentionally non-memoized
  // (svc-auth-rbac-17): the permission set is already in memory from the JWT, so
  // there is no DB hit to amortize. Memoization is not worth it at current scale.
  const entries = user.userPermissions ?? [];
  const effective: PermissionENUM[] = entries.filter((entry) => entry.organizationId === null || (organizationId !== null && entry.organizationId === organizationId)).flatMap((entry) => entry.permissions ?? []);

  const requireAny = opts.requireAny ?? [];
  const requireAll = opts.requireAll ?? [];

  // The wildcard does not bypass vault-key permissions: if the route requires any
  // exempt perm, fall through to the real grant check (which super-admin fails).
  const touchesExemptPermission = requireAny.some((p) => WILDCARD_EXEMPT_PERMISSIONS.has(p)) || requireAll.some((p) => WILDCARD_EXEMPT_PERMISSIONS.has(p));
  if (!touchesExemptPermission && effective.includes(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)) return true;

  if (requireAny.length === 0 && requireAll.length === 0) return false;

  const anyOk = requireAny.length === 0 || effective.some((p) => requireAny.includes(p));
  const allOk = requireAll.length === 0 || requireAll.every((p) => effective.includes(p));

  return anyOk && allOk;
}

/** The request fields that say who acts: during impersonation the target, not the administrator. */
export interface ActingRequest {
  user?: EvaluatedUser;
  impersonation?: { effectiveUserId: string; effectiveUserPermissions: UserPermissionEntry[] } | null;
}

export function actingUserOf<U extends EvaluatedUser>(request: ActingRequest & { user?: U }): U | EvaluatedUser | undefined {
  return request.impersonation ? { sub: request.impersonation.effectiveUserId, userPermissions: request.impersonation.effectiveUserPermissions } : request.user;
}
