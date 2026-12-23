import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Observable } from 'rxjs';
import { finalize } from 'rxjs/operators';
import { RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { AUDIT_PLATFORM_ACCESS_KEY, AuditPlatformAccessOptions } from '../decorators/auditPlatformAccess.decorator.js';
import type { RequestWithImpersonation } from '../middleware/impersonationContext.middleware.js';
import { auditedOrgId } from '../helpers/auditedOrgId.js';

@Injectable()
export class AuditPlatformAccessInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditPlatformAccessInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: PlatformAuditLogService,
    @InjectRepository(RoleMembership, 'read')
    private readonly memberships: Repository<RoleMembership>,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    // finalize fires on BOTH success and error paths. Spec §5.6 wants every
    // impersonated request audited regardless of handler outcome. One that a guard
    // refuses never gets here: ImpersonationContextMiddleware writes that row. The maybeAudit call is fire-and-forget; we never block the
    // response on the audit write.
    ctx.switchToHttp().getRequest<RequestWithImpersonation>().auditedByInterceptor = true;
    return next.handle().pipe(
      finalize(() => {
        void this.maybeAudit(ctx);
      }),
    );
  }

  private async maybeAudit(ctx: ExecutionContext): Promise<void> {
    try {
      const req = ctx.switchToHttp().getRequest<
        RequestWithImpersonation & {
          user?: { sub: string };
          params?: Record<string, string>;
          query?: Record<string, unknown>;
          method?: string;
          path?: string;
          route?: { path?: string };
          platformRole?: 'PLATFORM_ADMIN' | 'SUPER_ADMIN';
        }
      >();

      // If the request was rejected by AccessTokenGuard (401), req.user is unset.
      // Skip the audit write — actorUserId is type uuid and '<unknown>' would
      // fail the INSERT. Unauthenticated requests are not auditable as platform
      // actions.
      if (!req.user?.sub) return;

      const opts = this.reflector.get<AuditPlatformAccessOptions | undefined>(AUDIT_PLATFORM_ACCESS_KEY, ctx.getHandler());

      const inImpersonation = !!req.impersonation;
      const hasDecorator = !!opts;
      if (!inImpersonation && !hasDecorator) return; // bucket 2 — skip

      const action = hasDecorator ? opts.action : 'platform.impersonation.viewed';
      const targetResourceType = hasDecorator ? (opts.targetResourceType ?? null) : null;
      const targetResourceId = hasDecorator && opts.targetResourceIdParam ? (req.params?.[opts.targetResourceIdParam] ?? null) : null;
      const targetOrgId = auditedOrgId(req, req.impersonation?.effectiveOrgId ?? null);
      // Express 5 types req.route as `any`; narrow its path to a string.
      const rawRoutePath = (req.route as { path?: unknown } | undefined)?.path;
      const routePath = typeof rawRoutePath === 'string' ? rawRoutePath : undefined;

      // svc-26-F3: on non-platform routes PlatformAdminGuard never runs, so
      // req.platformRole is absent. Resolve the real role from the admin's
      // platform-scoped RoleMembership rather than defaulting to PLATFORM_ADMIN,
      // which would mis-stamp SUPER_ADMIN impersonation sessions.
      const actorRole = req.platformRole ?? (await this.resolveAdminRole(req.user.sub));

      await this.audit.auditPlatformAction({
        actorUserId: req.user.sub,
        actorRole,
        action,
        targetOrgId,
        targetResourceType,
        targetResourceId,
        impersonationSessionId: req.impersonation?.sessionId ?? null,
        metadata: {
          route: routePath ?? req.path ?? null,
          method: req.method ?? null,
          cursored: !!(req.query && 'cursor' in (req.query as Record<string, unknown>)),
        },
      });
    } catch (err) {
      this.logger.error('AuditPlatformAccessInterceptor write failed', err as Error);
      // Swallow — observability, not auditability of writes (writes audit via service hooks).
    }
  }

  /**
   * Resolve the platform admin's real role from their null-org RoleMembership.
   * Called only on non-platform routes where PlatformAdminGuard has not yet
   * stamped req.platformRole (svc-26-F3). Returns 'PLATFORM_ADMIN' as a
   * conservative fallback when the DB lookup fails or returns no row —
   * better to under-attribute privilege than to attribute SUPER_ADMIN
   * to an ordinary admin in an unexpected failure scenario.
   */
  private async resolveAdminRole(userId: string): Promise<'PLATFORM_ADMIN' | 'SUPER_ADMIN'> {
    try {
      const membership = await this.memberships.findOne({
        where: { userId, organizationId: IsNull(), isActive: true },
        relations: { role: true },
      });
      const roleENUM = membership?.role?.roleENUM;
      if (roleENUM === RoleENUM.SUPER_ADMIN) return 'SUPER_ADMIN';
      return 'PLATFORM_ADMIN';
    } catch {
      return 'PLATFORM_ADMIN';
    }
  }
}
