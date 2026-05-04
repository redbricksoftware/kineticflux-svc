import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { StringUtil } from '../../utils/string.util';
import { PERMISSIONS_ALL_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator';

interface UserPermissionEntry {
  organizationId: string | null;
  permissions: PermissionENUM[];
}

interface RequestUser {
  sub: string;
  userPermissions?: UserPermissionEntry[];
}

@Injectable()
export class PermissionsRESTGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsRESTGuard.name);

  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const controllerName = context.getClass().name;
    const handlerName = context.getHandler().name;

    const requiredAny = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    const requiredAll = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_ALL_KEY, [context.getHandler(), context.getClass()]);

    if ((!requiredAny || requiredAny.length === 0) && (!requiredAll || requiredAll.length === 0)) {
      return false;
    }

    const request = context.switchToHttp().getRequest<{ user?: RequestUser; params?: Record<string, string> }>();
    const user = request.user;

    if (!user || StringUtil.isUndefinedOrBlank(user.sub)) {
      throw new UnauthorizedException();
    }

    const orgIdFromPath = request.params?.orgId ?? null;

    const effective = (user.userPermissions ?? []).filter((entry) => entry.organizationId === null || (orgIdFromPath !== null && entry.organizationId === orgIdFromPath)).flatMap((entry) => entry.permissions ?? []);

    const isSuperAdmin = effective.includes(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN);
    if (isSuperAdmin) return true;

    const anyOk = !requiredAny || requiredAny.length === 0 || effective.some((p) => requiredAny.includes(p));
    const allOk = !requiredAll || requiredAll.length === 0 || requiredAll.every((p) => effective.includes(p));

    const allowed = anyOk && allOk;
    if (!allowed) {
      const required = [...(requiredAny ?? []), ...(requiredAll ?? [])];
      this.logger.warn(`User ${user.sub} missing permissions for ${controllerName}.${handlerName}: ${required.join(', ')}`);
    }
    return allowed;
  }
}
