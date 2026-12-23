import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ImpersonationElevation } from '@kineticflux/shared-dto';
import { IS_READ_KEY } from '../decorators/isRead.decorator.js';
import type { RequestWithImpersonation } from '../middleware/impersonationContext.middleware.js';
import { decodeImpersonationReason } from '../helpers/impersonationReasonTransport.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MIN_REASON = 10;
const MAX_REASON = 500;

@Injectable()
export class PlatformImpersonationReadOnlyGuard implements CanActivate {
  constructor(
    @InjectRepository(ImpersonationElevation) private readonly elevations: Repository<ImpersonationElevation>,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<RequestWithImpersonation & { method: string; header: (n: string) => string | undefined; params?: Record<string, string>; route?: { path?: string }; path?: string }>();
    if (!req.impersonation) return true;
    if (READ_METHODS.has(req.method)) return true;
    if (this.reflector.get<boolean | undefined>(IS_READ_KEY, ctx.getHandler())) return true;

    const elevate = req.header('x-impersonation-elevate');
    if (elevate !== '1') {
      throw new ForbiddenException({
        code: 'IMPERSONATION_READ_ONLY',
        message: 'Writes during impersonation require X-Impersonation-Elevate: 1 with X-Impersonation-Reason. End impersonation to act as yourself.',
      });
    }

    // WEB-BUG-002: the header carries the reason base64-encoded (web/src/
    // auth/impersonation/reasonTransport.ts) so non-Latin1 justifications
    // survive the HTTP header ByteString restriction. Decode FAILS CLOSED —
    // a missing header and an undecodable/malformed one are treated
    // identically (both yield `reason === null` below): reject the elevated
    // write rather than proceed with an empty or silently-mangled reason. A
    // privileged action with no recorded justification is exactly what this
    // guard exists to prevent.
    const rawReason = req.header('x-impersonation-reason');
    const reason = rawReason ? decodeImpersonationReason(rawReason) : null;
    if (!reason || reason.length < MIN_REASON || reason.length > MAX_REASON) {
      throw new BadRequestException({
        code: 'ELEVATION_REASON_INVALID',
        message: `X-Impersonation-Reason must be ${MIN_REASON}-${MAX_REASON} characters.`,
      });
    }

    // Express 5 types `req.route` as `any`; narrow its `path` explicitly so the
    // fallback chain stays type-safe.
    const routePath = (req.route as { path?: unknown } | undefined)?.path;
    await this.elevations.insert({
      sessionId: req.impersonation.sessionId,
      requestedAt: new Date(),
      method: req.method,
      route: (typeof routePath === 'string' ? routePath : undefined) ?? req.path ?? '<unknown>',
      routeParams: req.params && Object.keys(req.params).length > 0 ? req.params : null,
      reason,
      outcome: 'allowed',
    });

    return true;
  }
}
