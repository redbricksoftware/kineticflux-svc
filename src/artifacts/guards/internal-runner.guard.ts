import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { StringUtil } from '../../utils/string.util.js';
import { verifyInternalHmac, HmacVerifyResult } from './hmac-verifier.js';

/**
 * Guards the `/internal/...` runner-only endpoints.
 *
 * Validates `Authorization: Bearer <SVC_INTERNAL_TOKEN>` header. The token is
 * a shared secret configured via the `SVC_INTERNAL_TOKEN` env var.
 *
 * Also verifies the HMAC signature (`X-Internal-Signature` +
 * `X-Internal-Timestamp` headers). Both headers are required on every request.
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
      // Captured by the body parser's verify hook (main.ts captureRawBody) — the
      // EXACT incoming bytes, needed for v2 HMAC body binding. Undefined for
      // bodyless GETs (treated as the empty string).
      rawBody?: Buffer;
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
    const nonce = this.headerStr(request.headers['x-internal-nonce']);
    const sigVersion = this.headerStr(request.headers['x-internal-sig-version']);

    if (!sig || !ts || !nonce) {
      this.logger.warn(`InternalRunnerGuard: HMAC headers missing from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC signature required');
    }

    // RE-1: only the v2 signed form is accepted (body-bound + nonce). A request
    // without `X-Internal-Sig-Version: 2` is a legacy/replayable v1 signature and
    // is rejected — every signer (runner workers, sse-gateway) emits v2.
    if (sigVersion !== '2') {
      this.logger.warn(`InternalRunnerGuard: rejecting non-v2 HMAC (version=${sigVersion ?? 'absent'}) from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC verification failed');
    }

    // M19: the runner signs over the request *pathname* only (see runner
    // hmacSigner — `path` is always a clean /internal/... pathname, never a
    // query string). Strip any query/fragment from request.url before verifying
    // so the canonical signed value matches and an attacker cannot perturb the
    // signed material by appending query parameters.
    const signedPath = this.pathnameOf(request.url ?? '/');

    // v2 binds sha256(body); the signer hashed the exact bytes it sent, so we
    // hash the exact bytes we received (req.rawBody). Bodyless GETs ⇒ ''.
    const body = request.rawBody ? request.rawBody.toString('utf8') : '';

    const result = verifyInternalHmac(expectedToken as string, request.method ?? 'POST', signedPath, ts, nonce, body, sig);
    if (result !== HmacVerifyResult.VALID) {
      this.logger.warn(`InternalRunnerGuard: HMAC ${result} from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      // Don't echo the specific result to the caller: EXPIRED vs INVALID is a
      // replay/timing oracle (tells a prober whether their timestamp was in the
      // window vs the signature was wrong). The detail stays in the WARN log
      // above for ops. (F5-FU1)
      throw new UnauthorizedException('HMAC verification failed');
    }

    this.logger.log(`${request.method ?? '?'} ${request.url ?? '?'} from ${request.ip ?? 'unknown'}`);
    return true;
  }

  private headerStr(h: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(h) ? h[0] : h;
    return raw?.trim() || undefined;
  }

  /**
   * Returns the pathname portion of a request URL, dropping any query string
   * or fragment. request.url is origin-relative (e.g. "/internal/...?x=1"),
   * so parse against a dummy base.
   */
  private pathnameOf(url: string): string {
    try {
      return new URL(url, 'http://internal').pathname;
    } catch {
      const q = url.indexOf('?');
      return q === -1 ? url : url.slice(0, q);
    }
  }
}
