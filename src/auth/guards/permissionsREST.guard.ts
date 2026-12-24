import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { StringUtil } from '../../utils/string.util.js';
import { NO_PERMISSION_CHECK_KEY, PERMISSIONS_ALL_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';
import { actingUserOf, evaluateUserPermissions } from '../services/permission-evaluator.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../services/platformExcludedPermissions.js';

interface RequestUser {
  sub: string;
  userPermissions?: { organizationId: string | null; permissions: PermissionENUM[] }[];
}

@Injectable()
export class PermissionsRESTGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsRESTGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const controllerName = context.getClass().name;
    const handlerName = context.getHandler().name;

    // @Public() routes are fully exempt from the global auth pipeline (their
    // own controller guard, if any, has already enforced their real auth).
    // Short-circuit before touching request.user — public routes (webhooks,
    // internal-token endpoints, login) carry no JWT user.
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<{
      user?: RequestUser;
      params?: Record<string, string>;
      impersonation?: {
        effectiveUserId: string;
        effectiveOrgId: string;
        effectiveUserPermissions: { organizationId: string | null; permissions: PermissionENUM[] }[];
      } | null;
    }>();
    const orgIdFromPath = request.params?.orgId ?? null;

    // Before the opt-out below, because those routes check the admin, and not the user. (svc-085-01)
    if (request.impersonation && orgIdFromPath !== null && orgIdFromPath !== request.impersonation.effectiveOrgId) {
      this.logger.warn(`Denied ${controllerName}.${handlerName}: user ${request.user?.sub} impersonates a user of organization ${request.impersonation.effectiveOrgId}, not of ${orgIdFromPath}`);
      return false;
    }

    const requireAny = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    const requireAll = this.reflector.getAllAndOverride<PermissionENUM[] | undefined>(PERMISSIONS_ALL_KEY, [context.getHandler(), context.getClass()]);

    const hasRequired = (requireAny && requireAny.length > 0) || (requireAll && requireAll.length > 0);

    if (!hasRequired) {
      // Deny-by-default: a route with no @RequirePermissions is rejected unless
      // it explicitly opts out via @NoPermissionCheck() (method- or class-level).
      // @RequirePermissions ALWAYS takes precedence over a class-level opt-out
      // (we only consult the opt-out when no permissions are declared), so a
      // mostly-auth-only controller can still gate individual handlers.
      const optedOut = this.reflector.getAllAndOverride<boolean | undefined>(NO_PERMISSION_CHECK_KEY, [context.getHandler(), context.getClass()]);
      if (optedOut) return true;
      this.logger.warn(`Denied ${controllerName}.${handlerName}: no @RequirePermissions and no @NoPermissionCheck() opt-out (deny-by-default).`);
      return false;
    }

    const user = request.user;

    if (!user || StringUtil.isUndefinedOrBlank(user.sub)) {
      throw new UnauthorizedException();
    }

    if (request.impersonation) {
      const touchesExcluded =
        (requireAny?.some((p) => PLATFORM_EXCLUDED_PERMISSIONS.has(p)) ?? false) ||
        (requireAll?.some((p) => PLATFORM_EXCLUDED_PERMISSIONS.has(p)) ?? false);
      if (touchesExcluded) {
        this.logger.warn(`Denied ${controllerName}.${handlerName}: impersonation cannot exercise platform-excluded vault permissions`);
        return false;
      }
    }

    // When impersonation is active, evaluate against the effective user's permissions,
    // not the admin's JWT claims. Wiring lives in ImpersonationContextMiddleware (Task 20).
    const evalUser = actingUserOf(request) ?? user;

    const allowed = evaluateUserPermissions(evalUser, orgIdFromPath, { requireAny, requireAll });

    if (!allowed) {
      const required = [...(requireAny ?? []), ...(requireAll ?? [])];
      this.logger.warn(`User ${user.sub} missing permissions for ${controllerName}.${handlerName}: ${required.join(', ')}`);
    }
    return allowed;
  }
}
