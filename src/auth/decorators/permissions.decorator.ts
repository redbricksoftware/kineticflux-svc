import { SetMetadata } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';

export const PERMISSIONS_KEY = 'permissions';

export const RequirePermissions = (
  permissions: PermissionENUM | PermissionENUM[],
) =>
  SetMetadata(
    PERMISSIONS_KEY,
    Array.isArray(permissions) ? permissions : [permissions],
  );
