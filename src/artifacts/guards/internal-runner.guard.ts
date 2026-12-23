import { CanActivate, ConflictException, ExecutionContext, Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

/**
 * RES-SVC-12: how long a runner should wait before retrying an internal call
 * that failed because svc is MISCONFIGURED (no SVC_INTERNAL_TOKEN). Long enough
 * that a retry storm doesn't pile onto a rollout, short enough that work
 * resumes promptly once the env var lands.
 */
const INTERNAL_MISCONFIG_RETRY_AFTER_SECONDS = 30;
import { timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { INTERNAL_HMAC_MAX_AGE_SEC } from '@kineticflux/shared-dto/network';
import { StringUtil } from '../../utils/string.util.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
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
 * Replay protection (XC-internal-channel-F2 / XC-jwt-cors-cookies-F3):
 * After the timestamp window and HMAC signature are validated, the guard
 * records the nonce in Redis with TTL = INTERNAL_HMAC_MAX_AGE_SEC.  A second
 * request carrying an identical nonce within that window is rejected, preventing
 * same-payload replay attacks against non-idempotent endpoints (e.g. artifact
 * POST, terminal-status write).  Redis outages fail-OPEN for this defence
 * layer only (the shared-secret + timestamp window remain in force), consistent
 * with the throttler fallback posture and the internal-channel trust model.
 *
 * Only cloud workers use this guard — on-prem agents authenticate via their
 * session bearer (Phase 3). For now any valid bearer token that matches
 * SVC_INTERNAL_TOKEN is accepted.
 *
 * To change the token without an outage, svc also takes SVC_INTERNAL_TOKEN_PREVIOUS
 * while it is set: svc first with both, then the callers (runner, sse-gateway) with the
 * new one, then remove the previous one from svc. (006-03)
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 */
@Injectable()
export class InternalRunnerGuard implements CanActivate {
  private readonly logger = new Logger(InternalRunnerGuard.name);
  private warnedOfPreviousAt = 0;

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      method?: string;
      url?: string;
      ip?: string;
      // Captured by the body parser's verify hook (httpHardening.ts captureRawBody) — the
      // EXACT incoming bytes, needed for v2 HMAC body binding. Undefined for
      // bodyless GETs (treated as the empty string).
      rawBody?: Buffer;
    }>();

    const expectedToken = process.env['SVC_INTERNAL_TOKEN'];
    if (StringUtil.isUndefinedOrBlank(expectedToken)) {
      // RES-SVC-12: an unset SVC_INTERNAL_TOKEN is a SERVER misconfiguration,
      // not a caller auth failure. As a 401 it was silent, permanent data loss:
      // a runner correctly treats 401 as "my credential is wrong, stop trying"
      // and abandons its work, so a config rollout that dropped the env var
      // discarded every in-flight artifact upload and terminal status with no
      // retry. 503 + Retry-After tells the runner to come back.
      this.logger.error('SVC_INTERNAL_TOKEN is not configured — internal endpoints cannot authenticate any caller');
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
    const previousToken = process.env['SVC_INTERNAL_TOKEN_PREVIOUS'];
    const isCurrent = this.same(token, expectedToken as string);
    const isPrevious = !StringUtil.isUndefinedOrBlank(previousToken) && this.same(token, previousToken as string);
    if (!isCurrent && !isPrevious) {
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

    const result = verifyInternalHmac(token, request.method ?? 'POST', signedPath, ts, nonce, body, sig);
    if (result !== HmacVerifyResult.VALID) {
      this.logger.warn(`InternalRunnerGuard: HMAC ${result} from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      // Don't echo the specific result to the caller: EXPIRED vs INVALID is a
      // replay/timing oracle (tells a prober whether their timestamp was in the
      // window vs the signature was wrong). The detail stays in the WARN log
      // above for ops. (F5-FU1)
      throw new UnauthorizedException('HMAC verification failed');
    }

    if (!isCurrent) this.warnOfPreviousToken(request.ip);

    // Replay protection: record the nonce in Redis so that an identical
    // (nonce, body, timestamp) triple cannot be replayed within the skew window.
    // NX semantics: if the key already exists (duplicate nonce), reject.
    // TTL = max-age window + 1 second so the nonce key always outlives the
    // timestamp window.  Without the +1, a request at exactly T+MAX_AGE would
    // have a still-valid timestamp (>= check) while the nonce TTL may have just
    // expired, creating a 1-second replay gap.  Redis outages fail-open: we log
    // a warn but still allow the request, because the shared-secret + timestamp
    // window remain in force as the primary replay bound.
    // (XC-internal-channel-F2 / XC-jwt-cors-cookies-F3)
    const nonceKey = `kf:hmac-nonce:${nonce}`;
    try {
      const set = await this.redis.set(nonceKey, '1', 'EX', INTERNAL_HMAC_MAX_AGE_SEC + 1, 'NX');
      if (set === null) {
        // NX returned null → key already existed → duplicate nonce within window.
        //
        // RES-SVC-12: 409, not 401. A legitimate at-least-once retry that reuses
        // its nonce is indistinguishable from an attack under a 401, and the
        // runner reads 401 as permanent and abandons the work. A nonce replay
        // discloses nothing an attacker doesn't already hold (they sent the
        // nonce), so it need not carry the timing-oracle 401 posture — while a
        // distinct code lets the caller re-sign and retry.
        this.logger.warn(`InternalRunnerGuard: replayed nonce from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
        throw new ConflictException({ code: 'NONCE_REPLAYED', message: 'Request nonce already used — re-sign with a fresh nonce and retry.' });
      }
    } catch (err) {
      if (err instanceof UnauthorizedException || err instanceof ConflictException) throw err;
      // Redis unavailable — fail-open (log and continue)
      this.logger.warn('InternalRunnerGuard: nonce-store unavailable, skipping replay check', { message: (err as Error).message });
    }

    this.logger.log(`${request.method ?? '?'} ${request.url ?? '?'} from ${request.ip ?? 'unknown'}`);
    return true;
  }

  private same(token: string, expected: string): boolean {
    const a = Buffer.from(token);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Every worker calls all the time, so one line a minute is enough to see that some still need the new token. */
  private warnOfPreviousToken(ip: string | undefined): void {
    if (Date.now() - this.warnedOfPreviousAt < 60_000) return;
    this.warnedOfPreviousAt = Date.now();
    this.logger.warn(`InternalRunnerGuard: a caller (${ip ?? 'unknown'}) still uses SVC_INTERNAL_TOKEN_PREVIOUS. Remove it only when this line no longer appears`);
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
