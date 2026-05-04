import { SetMetadata } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';

export const PERMISSIONS_KEY = 'permissions';
export const PERMISSIONS_ALL_KEY = 'permissions_all';

export const RequirePermissions = (permissions: PermissionENUM | PermissionENUM[]) => SetMetadata(PERMISSIONS_KEY, Array.isArray(permissions) ? permissions : [permissions]);

// AND semantics: user must have ALL listed permissions (within scope).
// SUPER_ADMIN_SUPER_ADMIN bypass still applies in PermissionsRESTGuard.
export const RequireAllPermissions = (permissions: PermissionENUM[]) => SetMetadata(PERMISSIONS_ALL_KEY, permissions);
