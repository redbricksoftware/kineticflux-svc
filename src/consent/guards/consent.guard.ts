import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRES_CONSENT_KEY, SKIP_CONSENT_KEY } from '../decorators/consent.decorators.js';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator.js';
import { ConsentEvaluationService } from '../services/consentEvaluation.service.js';

interface RequestUser {
  sub: string;
}

/**
 * Global consent gate (APP_GUARD in consent.module.ts): enforces APP_WIDE
 * consent on every org-scoped route, plus any FEATURE consent declared via
 * @RequiresConsent. Mirrors PermissionsRESTGuard's shape (Reflector-driven
 * metadata lookups, org id from the path) but runs independently of
 * permission checks — a route can be permission-allowed and consent-blocked.
 *
 * Fast path (SVC-PERF-003): ConsentEvaluationService caches the ACTIVE-notice
 * list for 10s and filters it against each assert's predicate BEFORE ever
 * looking up the caller's org role, so a request with no pending notices
 * costs zero DB queries here. When a route needs BOTH assertAppWideConsent
 * and assertFeatureConsent, the raw `request` object is passed through as a
 * request-scoped cache key so the (at most one) role lookup is shared
 * between the two calls instead of running twice.
 */
@Injectable()
export class ConsentGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly evaluation: ConsentEvaluationService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    const skipConsent = this.reflector.getAllAndOverride<boolean | undefined>(SKIP_CONSENT_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic || skipConsent) return true;

    const request = ctx.switchToHttp().getRequest<{ user?: RequestUser; params?: Record<string, string> }>();
    const user = request.user;
    // A route that is neither @Public() nor @SkipConsent() but has no
    // request.user means AccessTokenGuard (the global APP_GUARD ordered
    // ahead of this one) never ran or never populated the request — a
    // guard-wiring bug, not a legitimate anonymous request. Fail closed so a
    // future guard-reorder can't silently bypass consent enforcement.
    if (!user?.sub) return false;

    const orgId = request.params?.orgId ?? null;
    if (orgId) {
      await this.evaluation.assertAppWideConsent(orgId, user.sub, request);
    }

    const featureKey = this.reflector.getAllAndOverride<Parameters<ConsentEvaluationService['assertFeatureConsent']>[0] | undefined>(REQUIRES_CONSENT_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (featureKey) {
      if (!orgId) {
        // Dev-time misuse guard: @RequiresConsent presumes org context. A
        // plain Error (not an HttpException) so this fails loudly in
        // tests/CI rather than silently 200-ing in prod.
        throw new Error('@RequiresConsent used on a route without :orgId');
      }
      await this.evaluation.assertFeatureConsent(featureKey, orgId, user.sub, request);
    }

    return true;
  }
}
