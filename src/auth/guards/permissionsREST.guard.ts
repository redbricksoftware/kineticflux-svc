import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { StringUtil } from '../../utils/string.util';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';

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

    const required = this.reflector.getAllAndOverride<
      PermissionENUM[] | undefined
    >(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);

    if (!required || required.length === 0) {
      return false;
    }

    const allRequired: PermissionENUM[] = [
      ...required,
      PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
    ];

    const request = context
      .switchToHttp()
      .getRequest<{ user?: RequestUser; params?: Record<string, string> }>();
    const user = request.user;

    if (!user || StringUtil.isUndefinedOrBlank(user.sub)) {
      throw new UnauthorizedException();
    }

    const orgIdFromPath = request.params?.orgId ?? null;

    const effective = (user.userPermissions ?? [])
      .filter(
        (entry) =>
          entry.organizationId === null ||
          (orgIdFromPath !== null && entry.organizationId === orgIdFromPath),
      )
      .flatMap((entry) => entry.permissions ?? []);

    const allowed = effective.some((p) => allRequired.includes(p));
    if (!allowed) {
      this.logger.warn(
        `User ${user.sub} missing permissions for ${controllerName}.${handlerName}: ${allRequired.join(', ')}`,
      );
    }
    return allowed;
  }
}
