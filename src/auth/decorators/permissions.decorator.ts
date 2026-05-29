import { SetMetadata } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';

export const PERMISSIONS_KEY = 'permissions';
export const PERMISSIONS_ALL_KEY = 'permissions_all';
export const NO_PERMISSION_CHECK_KEY = 'no_permission_check';

export const RequirePermissions = (permissions: PermissionENUM | PermissionENUM[]) => SetMetadata(PERMISSIONS_KEY, Array.isArray(permissions) ? permissions : [permissions]);

// AND semantics: user must have ALL listed permissions (within scope).
// SUPER_ADMIN_SUPER_ADMIN bypass still applies in PermissionsRESTGuard.
export const RequireAllPermissions = (permissions: PermissionENUM[]) => SetMetadata(PERMISSIONS_ALL_KEY, permissions);

/**
 * Explicit opt-out from the globally-registered PermissionsRESTGuard
 * (APP_GUARD in app.module.ts). The guard is deny-by-default: a route with no
 * @RequirePermissions metadata is rejected. A handful of routes are
 * intentionally NOT permission-gated — public webhook/poll ingress
 * (auth IS an HMAC signature or poll API key), internal runner/agent endpoints
 * (auth IS the SVC_INTERNAL_TOKEN / agent bearer guard), unauthenticated auth
 * routes (login, refresh, password-reset), user self-service (own profile /
 * credentials), and auth-only catalog reads. Those carry @NoPermissionCheck()
 * so the absence of @RequirePermissions is explicit and auditable rather than
 * an accidental RBAC hole.
 *
 * Place at method level to opt out a single handler, or at controller (class)
 * level to opt out every handler. @RequirePermissions on a handler ALWAYS
 * wins over a class-level opt-out, so a controller that is mostly auth-only can
 * still permission-gate individual handlers.
 */
export const NoPermissionCheck = () => SetMetadata(NO_PERMISSION_CHECK_KEY, true);
