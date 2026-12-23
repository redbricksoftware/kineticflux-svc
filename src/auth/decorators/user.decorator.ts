import { ExecutionContext, createParamDecorator } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { type ActingRequest, actingUserOf } from '../services/permission-evaluator.js';

export interface UserPermissionEntry {
  organizationId: string | null;
  permissions: PermissionENUM[];
}

export interface RequestUser {
  sub: string;
  username: string;
  tokenVersion: number;
  userPermissions: UserPermissionEntry[];
  mustChangePassword: boolean;
  iat?: number;
  exp?: number;
}

export const CurrentUser = createParamDecorator((data: keyof RequestUser | undefined, ctx: ExecutionContext): unknown => {
  const request = ctx.switchToHttp().getRequest<{ user?: RequestUser }>();
  const user = request.user;
  if (!user) return undefined;
  return data ? user[data] : user;
});

export type ActingPerson = Pick<RequestUser, 'sub' | 'userPermissions'>;

/**
 * Whose rights count: during impersonation those of the target, as for the guard. For each check that
 * a handler makes itself. What is recorded as done stays with `CurrentUser`, the administrator. (svc-1003-02)
 */
export const ActingUser = createParamDecorator((_: unknown, ctx: ExecutionContext): unknown => actingUserOf(ctx.switchToHttp().getRequest<ActingRequest>()));
