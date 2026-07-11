import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';
import { ALLOWED_DURING_PASSWORD_CHANGE_KEY } from '../decorators/allowedDuringPasswordChange.decorator.js';
import type { RequestUser } from '../decorators/user.decorator.js';

/**
 * PL-1: while a user's mustChangePassword flag is set (temp password from
 * admin-create not yet rotated), every authenticated route is rejected except
 * the minimal allowlist marked @AllowedDuringPasswordChange. The flag on
 * request.user is DB-fresh — AccessTokenStrategy.validate loads the user row
 * per request — so an old access token cannot dodge the gate. Runs LAST in
 * the APP_GUARD chain (after authn/authz) so request.user is populated and
 * RBAC failures keep their own error shape.
 */
@Injectable()
export class PasswordChangeRequiredGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    const allowed = this.reflector.getAllAndOverride<boolean | undefined>(ALLOWED_DURING_PASSWORD_CHANGE_KEY, [context.getHandler(), context.getClass()]);
    if (allowed) return true;
    const request = context.switchToHttp().getRequest<{ user?: RequestUser }>();
    if (request.user?.mustChangePassword === true) {
      throw new ForbiddenException({ code: 'PASSWORD_CHANGE_REQUIRED', message: 'You must change your temporary password before using the API.' });
    }
    return true;
  }
}
