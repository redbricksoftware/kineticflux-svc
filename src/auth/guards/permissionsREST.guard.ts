import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { StringUtil } from '../../utils/string.util';
import { PERMISSIONS_ALL_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { evaluateUserPermissions } from '../services/permission-evaluator';

interface RequestUser {
  sub: string;
  userPermissions?: { organizationId: string | null; permissions: PermissionENUM[] }[];
}

@Injectable()
export class PermissionsRESTGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsRESTGuard.name);

  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const controllerName = context.getClass().name;
    const handlerName = context.getHandler().name;

    const requireAny = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    const requireAll = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_ALL_KEY, [context.getHandler(), context.getClass()]);

    if ((!requireAny || requireAny.length === 0) && (!requireAll || requireAll.length === 0)) {
      return false;
    }

    const request = context.switchToHttp().getRequest<{ user?: RequestUser; params?: Record<string, string> }>();
    const user = request.user;

    if (!user || StringUtil.isUndefinedOrBlank(user.sub)) {
      throw new UnauthorizedException();
    }

    const orgIdFromPath = request.params?.orgId ?? null;
    const allowed = evaluateUserPermissions(user, orgIdFromPath, { requireAny, requireAll });

    if (!allowed) {
      const required = [...(requireAny ?? []), ...(requireAll ?? [])];
      this.logger.warn(`User ${user.sub} missing permissions for ${controllerName}.${handlerName}: ${required.join(', ')}`);
    }
    return allowed;
  }
}
