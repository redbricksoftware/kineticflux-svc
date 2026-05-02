import { ExecutionContext, createParamDecorator } from '@nestjs/common';
import { PermissionENUM } from '@integrationbuilder/shared-dto';

export interface UserPermissionEntry {
  organizationId: string | null;
  permissions: PermissionENUM[];
}

export interface RequestUser {
  sub: string;
  username: string;
  tokenVersion: number;
  userPermissions: UserPermissionEntry[];
  iat?: number;
  exp?: number;
}

export const CurrentUser = createParamDecorator(
  (data: keyof RequestUser | undefined, ctx: ExecutionContext): unknown => {
    const request = ctx.switchToHttp().getRequest<{ user?: RequestUser }>();
    const user = request.user;
    if (!user) return undefined;
    return data ? user[data] : user;
  },
);
