import { Inject, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NextFunction, Request, Response } from 'express';
import { ExtractJwt } from 'passport-jwt';
import type { PlatformAuditActorRole } from '@kineticflux/shared-dto';
import { ImpersonationSession, PermissionENUM, UserPermissionEntryDTO } from '@kineticflux/shared-dto';
import { UserService } from '../../auth/services/user.service.js';
import { ACCESS_TOKEN_SECRET_INJECT } from '../../auth/strategies/accessToken.strategy.js';
import { verifyAccessToken } from '../../auth/utils/verifyAccessToken.js';
import { derivePlatformActorRole } from '../../auth/helpers/auditActor.js';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { PLATFORM_EXCLUDED_PERMISSIONS } from '../../auth/services/platformExcludedPermissions.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { auditedOrgId } from '../helpers/auditedOrgId.js';
import { runWithImpersonationContext } from '../helpers/impersonationContext.als.js';
import { parseImpersonationEnvInt } from '../helpers/impersonationEnv.js';

export interface RequestImpersonation {
  sessionId: string;
  adminUserId: string;
  effectiveUserId: string;
  effectiveOrgId: string;
  effectiveUserPermissions: UserPermissionEntryDTO[];
  expiresAt: Date;
}

export interface RequestWithImpersonation extends Request {
  user?: { sub: string };
  impersonation?: RequestImpersonation | null;
  /** Set once the request got past the guards, where the interceptor writes the audit row. */
  auditedByInterceptor?: boolean;
}

// Routes that must always run as the original admin, never under impersonation.
const IMPERSONATION_EXEMPT_ROUTES: ReadonlySet<string> = new Set(['POST /platform/impersonate/end', 'GET /platform/impersonate/current', 'POST /auth/refresh_token', 'POST /auth/logout']);

interface VerifiedJwt {
  sub: string;
  userPermissions?: UserPermissionEntryDTO[];
}

/** As AccessTokenStrategy reads it. What only that one takes for a token would act outside the session. (svc-952-01) */
const bearerToken = ExtractJwt.fromAuthHeaderAsBearerToken();

/**
 * Decode + verify the bearer token and pull both `sub` and `userPermissions`
 * out of the SAME verify call (SVC-PERF-013: no second/duplicate verify —
 * this is the only JWT verification this middleware performs; the guard's
 * own passport verify moments later is unavoidable given Nest runs
 * middleware before guards, so there is no already-verified token to reuse).
 */
function extractAndVerifyJwt(req: Request, secret: string): VerifiedJwt | null {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    // Pin HS256 (via the shared helper) so this verify can't be tricked into
    // accepting a token with a different `alg` header — matching the passport
    // strategies. A future asymmetric-key change must not silently open an
    // algorithm-confusion hole on this security-sensitive path.
    const decoded = verifyAccessToken(token, secret) as { sub?: unknown; userPermissions?: unknown };
    if (typeof decoded.sub !== 'string') return null;
    return { sub: decoded.sub, userPermissions: decoded.userPermissions as UserPermissionEntryDTO[] | undefined };
  } catch {
    // Verify failed (expired / signature / malformed). Downstream AccessTokenGuard
    // will reject with the canonical 401; we silently pass through.
    return null;
  }
}

@Injectable()
export class ImpersonationContextMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ImpersonationContextMiddleware.name);

  constructor(
    @InjectRepository(ImpersonationSession, 'read') private readonly sessionsReader: Repository<ImpersonationSession>,
    @InjectRepository(ImpersonationSession) private readonly sessionsWriter: Repository<ImpersonationSession>,
    private readonly userService: UserService,
    @Inject(ACCESS_TOKEN_SECRET_INJECT) private readonly accessTokenSecret: string,
    private readonly audit: PlatformAuditLogService,
  ) {}

  /**
   * AuditPlatformAccessInterceptor writes a row for each request that reaches a
   * handler. Guards run before it, so what they refuse is written here (svc-085-02).
   */
  private auditIfRefused(req: RequestWithImpersonation, res: Response, session: RequestImpersonation, actorRole: PlatformAuditActorRole): void {
    if (req.auditedByInterceptor) return;
    const route = (req.route as { path?: unknown } | undefined)?.path;
    this.audit
      .auditPlatformAction({
        actorUserId: session.adminUserId,
        actorRole,
        action: 'platform.impersonation.refused',
        targetOrgId: auditedOrgId(req, session.effectiveOrgId),
        impersonationSessionId: session.sessionId,
        metadata: { route: typeof route === 'string' ? route : req.path, method: req.method, status: res.statusCode },
      })
      .catch((err) => this.logger.error('audit of a refused impersonated request failed', err));
  }

  async use(req: RequestWithImpersonation, res: Response, next: NextFunction): Promise<void> {
    // Nest middleware runs BEFORE guards, so passport-jwt has not yet populated
    // req.user. Verify the JWT ourselves to extract `sub` + `userPermissions`.
    // If verify fails, we pass through silently — AccessTokenGuard will reject
    // with the canonical 401.
    const verified = extractAndVerifyJwt(req, this.accessTokenSecret);
    if (!verified) {
      return next();
    }
    const userId = verified.sub;

    // SVC-PERF-013: impersonation is gated behind PLATFORM_IMPERSONATE at the
    // platform (organizationId: null) scope — see PlatformImpersonationController.
    // Only a caller whose OWN access token carries that permission could
    // possibly be the admin side of an active impersonation session, so for
    // the overwhelming majority of authenticated traffic (ordinary org users)
    // this in-memory check on the already-decoded JWT skips the read-replica
    // round-trip entirely instead of querying impersonation_sessions on
    // every single request.
    const canPossiblyBeImpersonating = evaluateUserPermissions({ sub: userId, userPermissions: verified.userPermissions }, null, { requireAny: [PermissionENUM.PLATFORM_IMPERSONATE] });
    if (!canPossiblyBeImpersonating) {
      req.impersonation = null;
      return next();
    }

    // Always use req.path (the actual URL path), not req.route?.path (which
    // is the middleware mount pattern like "/{*path}" in NestJS 11 / Express 5).
    // Normalize before matching: lowercase the path and strip any trailing
    // slash so a case- or trailing-slash variant of an exempt route (e.g.
    // `/platform/impersonate/end/` or `/Auth/Logout`) can't bypass the exempt
    // set and silently carry the impersonation context into a write. The
    // method stays as-is — Express already upper-cases it. (R-10.8)
    const routePath = req.path.toLowerCase().replace(/\/+$/, '') || '/';
    if (IMPERSONATION_EXEMPT_ROUTES.has(`${req.method} ${routePath}`)) {
      req.impersonation = null;
      return next();
    }

    const active = await this.sessionsReader.createQueryBuilder('s').where('s.adminUserId = :adminUserId', { adminUserId: userId }).andWhere('s.endedAt IS NULL').andWhere('s.expiresAt > NOW()').getOne();

    if (!active) {
      req.impersonation = null;
      return next();
    }

    // The session is for one organization, with a reason for that one. (svc-085-01)
    // Strip PLATFORM_EXCLUDED_PERMISSIONS so impersonation never grants org vault
    // cryptographic authority to platform staff.
    const effectiveUserPermissions = (await this.userService.computeUserPermissions(active.targetUserId))
      .filter((entry) => entry.organizationId === active.targetOrgId)
      .map((entry) => ({
        ...entry,
        permissions: (entry.permissions ?? []).filter((p) => !PLATFORM_EXCLUDED_PERMISSIONS.has(p)),
      }));

    const initialMs = parseImpersonationEnvInt('IMPERSONATION_INITIAL_DURATION_MIN', 60) * 60_000;
    const hardCapMs = parseImpersonationEnvInt('IMPERSONATION_HARD_CAP_HOURS', 4) * 3_600_000;
    const newExpiresAt = new Date(Math.min(Date.now() + initialMs, active.startedAt.getTime() + hardCapMs));

    // Fire-and-forget activity bump — must not block or break the request.
    this.sessionsWriter.update(active.id, { lastActivityAt: new Date(), expiresAt: newExpiresAt }).catch((err) => this.logger.error('impersonation activity-bump failed', err));

    const session: RequestImpersonation = {
      sessionId: active.id,
      adminUserId: active.adminUserId,
      effectiveUserId: active.targetUserId,
      effectiveOrgId: active.targetOrgId,
      effectiveUserPermissions,
      expiresAt: newExpiresAt,
    };
    req.impersonation = session;
    const actorRole = derivePlatformActorRole(verified) ?? 'PLATFORM_ADMIN';
    // Express puts the route on the request once it finds it. Without one nothing was refused.
    const before: unknown = req.route;
    res.once('finish', () => {
      if (req.route !== before) this.auditIfRefused(req, res, session, actorRole);
    });

    // Enter the ALS scope and continue the chain inside it. The platform
    // audit/event listeners read the impersonation context from ALS (they fire
    // synchronously within the request's events.emit), while the request itself
    // already carries the same data on `req.impersonation` for any code that
    // prefers to read it explicitly (e.g. AuditPlatformAccessInterceptor).
    runWithImpersonationContext(
      {
        sessionId: active.id,
        adminUserId: active.adminUserId,
        effectiveUserId: active.targetUserId,
        effectiveOrgId: active.targetOrgId,
      },
      () => next(),
    );
  }
}
