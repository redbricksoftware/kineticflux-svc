import { PermissionENUM } from '@kineticflux/shared-dto';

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

/**
 * Evaluate whether `user` holds the required permissions when acting in
 * the scope of `organizationId`. Platform-scoped entries (`organizationId:
 * null`) apply to every org. `SUPER_ADMIN_SUPER_ADMIN` short-circuits to
 * true.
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

  if (effective.includes(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)) return true;

  const requireAny = opts.requireAny ?? [];
  const requireAll = opts.requireAll ?? [];

  if (requireAny.length === 0 && requireAll.length === 0) return false;

  const anyOk = requireAny.length === 0 || effective.some((p) => requireAny.includes(p));
  const allOk = requireAll.length === 0 || requireAll.every((p) => effective.includes(p));

  return anyOk && allOk;
}
