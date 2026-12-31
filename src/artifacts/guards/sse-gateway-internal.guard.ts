import { CanActivate, ConflictException, ExecutionContext, Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { INTERNAL_HMAC_MAX_AGE_SEC, INTERNAL_HMAC_MAX_FUTURE_SEC } from '@kineticflux/shared-dto/network';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { verifyInternalHmac, HmacVerifyResult } from './hmac-verifier.js';
import { InternalToken } from './internalToken.js';

const INTERNAL_MISCONFIG_RETRY_AFTER_SECONDS = 30;
const FALLBACK_WARN_EVERY_MS = 60_000;

/**
 * Guards internal endpoints called exclusively by `sse-gateway` (currently
 * `GET /internal/runs/:flowRunId/owner`).
 *
 * Uses a dedicated `SSE_GATEWAY_INTERNAL_TOKEN` (with `_PREVIOUS` rotation
 * support) so a compromised runner worker holding `SVC_INTERNAL_TOKEN` cannot
 * probe run ownership and vice versa (High #5).
 *
 * Backwards-compatible migration path:
 *  - When `SSE_GATEWAY_INTERNAL_TOKEN` IS configured: ONLY
 *    `SSE_GATEWAY_INTERNAL_TOKEN` (and `SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS`)
 *    are accepted. `SVC_INTERNAL_TOKEN` is rejected with 401.
 *  - When `SSE_GATEWAY_INTERNAL_TOKEN` is NOT configured: falls back to
 *    `SVC_INTERNAL_TOKEN` (and `SVC_INTERNAL_TOKEN_PREVIOUS`) with a
 *    rate-limited warning reminding ops to configure the dedicated secret.
 *  - When NEITHER is configured: throws retryable 503 (RES-SVC-12).
 */
@Injectable()
export class SseGatewayInternalGuard implements CanActivate {
  private readonly logger = new Logger(SseGatewayInternalGuard.name);
  private readonly dedicatedToken = new InternalToken('SSE_GATEWAY_INTERNAL_TOKEN', this.logger);
  private readonly legacyToken = new InternalToken('SVC_INTERNAL_TOKEN', this.logger);
  private fallbackWarnedAt = 0;

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      method?: string;
      url?: string;
      ip?: string;
      rawBody?: Buffer;
    }>();

    const useDedicated = this.dedicatedToken.isConfigured();
    const activeToken = useDedicated ? this.dedicatedToken : this.legacyToken;

    if (!activeToken.isConfigured()) {
      this.logger.error('Neither SSE_GATEWAY_INTERNAL_TOKEN nor SVC_INTERNAL_TOKEN is configured — sse-gateway internal endpoints cannot authenticate');
      const err = new ServiceUnavailableException('Internal endpoint not configured');
      Object.assign(err, { retryAfterSeconds: INTERNAL_MISCONFIG_RETRY_AFTER_SECONDS });
      throw err;
    }

    const authHeader = request.headers['authorization'];
    const rawHeader = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!rawHeader || !rawHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or malformed Authorization header');
    }

    const token = rawHeader.slice('Bearer '.length).trim();
    const which = activeToken.match(token);
    if (!which) {
      this.logger.warn(`SseGatewayInternalGuard: invalid token from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('Invalid internal token');
    }

    const sig = this.headerStr(request.headers['x-internal-signature']);
    const ts = this.headerStr(request.headers['x-internal-timestamp']);
    const nonce = this.headerStr(request.headers['x-internal-nonce']);
    const sigVersion = this.headerStr(request.headers['x-internal-sig-version']);

    if (!sig || !ts || !nonce) {
      this.logger.warn(`SseGatewayInternalGuard: HMAC headers missing from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC signature required');
    }

    if (sigVersion !== '2') {
      this.logger.warn(`SseGatewayInternalGuard: rejecting non-v2 HMAC (version=${sigVersion ?? 'absent'}) from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC verification failed');
    }

    const signedPath = this.pathnameOf(request.url ?? '/');
    const body = request.rawBody ? request.rawBody.toString('utf8') : '';

    const result = verifyInternalHmac(token, request.method ?? 'POST', signedPath, ts, nonce, body, sig);
    if (result !== HmacVerifyResult.VALID) {
      this.logger.warn(`SseGatewayInternalGuard: HMAC ${result} from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC verification failed');
    }

    if (which === 'previous') {
      activeToken.warnOfPrevious(request.ip);
    }
    if (!useDedicated && Date.now() - this.fallbackWarnedAt >= FALLBACK_WARN_EVERY_MS) {
      this.fallbackWarnedAt = Date.now();
      this.logger.warn('SSE_GATEWAY_INTERNAL_TOKEN is unset; falling back to legacy SVC_INTERNAL_TOKEN. Configure SSE_GATEWAY_INTERNAL_TOKEN in both svc and sse-gateway.');
    }

    const nonceKey = `kf:hmac-nonce:${nonce}`;
    try {
      const set = await this.redis.set(nonceKey, '1', 'EX', INTERNAL_HMAC_MAX_FUTURE_SEC + INTERNAL_HMAC_MAX_AGE_SEC + 1, 'NX');
      if (set === null) {
        this.logger.warn(`SseGatewayInternalGuard: replayed nonce from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
        throw new ConflictException({ code: 'NONCE_REPLAYED', message: 'Request nonce already used — re-sign with a fresh nonce and retry.' });
      }
    } catch (err) {
      if (err instanceof UnauthorizedException || err instanceof ConflictException) throw err;
      this.logger.warn('SseGatewayInternalGuard: nonce-store unavailable, skipping replay check', { message: (err as Error).message });
    }

    this.logger.log(`${request.method ?? '?'} ${request.url ?? '?'} from ${request.ip ?? 'unknown'}`);
    return true;
  }

  private headerStr(h: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(h) ? h[0] : h;
    return raw?.trim() || undefined;
  }

  private pathnameOf(url: string): string {
    try {
      return new URL(url, 'http://internal').pathname;
    } catch {
      const q = url.indexOf('?');
      return q === -1 ? url : url.slice(0, q);
    }
  }
}
