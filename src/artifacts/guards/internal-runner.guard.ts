import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { StringUtil } from '../../utils/string.util';
import { verifyInternalHmac, HmacVerifyResult } from './hmac-verifier';

/**
 * Guards the `/internal/...` runner-only endpoints.
 *
 * Validates `Authorization: Bearer <SVC_INTERNAL_TOKEN>` header. The token is
 * a shared secret configured via the `SVC_INTERNAL_TOKEN` env var.
 *
 * Also verifies an optional HMAC signature (`X-Internal-Signature` +
 * `X-Internal-Timestamp` headers). During rollout the HMAC check is opt-in:
 * - Headers present → always verify; reject if EXPIRED or INVALID.
 * - Headers absent + `REQUIRE_INTERNAL_HMAC=true` → reject.
 * - Headers absent + env not set → allow (backward compat while runners deploy).
 *
 * Only cloud workers use this guard — on-prem agents authenticate via their
 * session bearer (Phase 3). For now any valid bearer token that matches
 * SVC_INTERNAL_TOKEN is accepted.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 */
@Injectable()
export class InternalRunnerGuard implements CanActivate {
  private readonly logger = new Logger(InternalRunnerGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      method?: string;
      url?: string;
      ip?: string;
    }>();

    const expectedToken = process.env['SVC_INTERNAL_TOKEN'];
    if (StringUtil.isUndefinedOrBlank(expectedToken)) {
      this.logger.warn('SVC_INTERNAL_TOKEN is not configured — internal endpoint rejects all requests');
      throw new UnauthorizedException('Internal endpoint not configured');
    }

    const authHeader = request.headers['authorization'];
    const rawHeader = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!rawHeader || !rawHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or malformed Authorization header');
    }

    const token = rawHeader.slice('Bearer '.length).trim();
    const tokenBuf = Buffer.from(token);
    const expectedBuf = Buffer.from(expectedToken as string);
    if (tokenBuf.length !== expectedBuf.length || !timingSafeEqual(tokenBuf, expectedBuf)) {
      this.logger.warn(`InternalRunnerGuard: invalid token from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('Invalid internal token');
    }

    const sig = this.headerStr(request.headers['x-internal-signature']);
    const ts = this.headerStr(request.headers['x-internal-timestamp']);
    const requireHmac = process.env['REQUIRE_INTERNAL_HMAC'] === 'true';

    if (sig && ts) {
      const result = verifyInternalHmac(
        expectedToken as string,
        request.method ?? 'POST',
        request.url ?? '/',
        ts,
        sig,
      );
      if (result !== HmacVerifyResult.VALID) {
        this.logger.warn(`InternalRunnerGuard: HMAC ${result} from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
        throw new UnauthorizedException(`HMAC verification failed: ${result}`);
      }
    } else if (requireHmac) {
      this.logger.warn(`InternalRunnerGuard: HMAC required but missing from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC signature required');
    }

    this.logger.log(`${request.method ?? '?'} ${request.url ?? '?'} from ${request.ip ?? 'unknown'}`);
    return true;
  }

  private headerStr(h: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(h) ? h[0] : h;
    return raw?.trim() || undefined;
  }
}
