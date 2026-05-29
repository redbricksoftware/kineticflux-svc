import { ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';

/**
 * Authenticates the bearer JWT (passport 'jwt' strategy) and populates
 * `request.user`.
 *
 * Registered as a global APP_GUARD (app.module.ts) so authentication runs for
 * every route BEFORE the global PermissionsRESTGuard (authorization) — global
 * guards execute in registration order, and authz needs `request.user`.
 *
 * Routes that are intentionally unauthenticated, or that carry their OWN auth
 * (webhook HMAC / poll API key, internal SVC_INTERNAL_TOKEN, agent bearer, MCP
 * bridge), opt out with @Public(); their own controller-scoped guard (if any)
 * still runs and enforces the real auth. Without @Public() a route with no JWT
 * would 401 here.
 *
 * Still exported and applied per-controller as @UseGuards(AccessTokenGuard, …)
 * across the codebase; running twice (global + controller) is idempotent.
 */
@Injectable()
export class AccessTokenGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    return super.canActivate(context);
  }
}
