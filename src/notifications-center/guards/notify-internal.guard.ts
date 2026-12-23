import { CanActivate, ExecutionContext, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { INTERNAL_HMAC_MAX_AGE_SEC } from '@kineticflux/shared-dto/network';
import { StringUtil } from '../../utils/string.util.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { verifyInternalHmac, HmacVerifyResult } from '../../artifacts/guards/hmac-verifier.js';

/**
 * Guards `POST /internal/notifications/billing-event` — the token-svc → svc
 * billing-event notification bridge (Flux D Task 20).
 *
 * A clone of `InternalRunnerGuard` (`svc/src/artifacts/guards/internal-runner.guard.ts`)
 * keyed on a DISTINCT shared secret, `NOTIFY_INTERNAL_TOKEN`, so a compromise
 * of the notify-bridge credential can't be replayed against the
 * runner-worker `/internal/*` surface (guarded by `SVC_INTERNAL_TOKEN`) or
 * vice versa. Verification (Bearer token + v2 HMAC + Redis nonce replay) is
 * otherwise identical — both this guard and token-svc's signer
 * (`internal-hmac-signer.ts`) verify/sign via the SAME shared canonical-string
 * helper (`@kineticflux/shared-dto/network`), so they can never drift
 * (SEC-3 / RE-1).
 *
 * Replay protection uses a guard-scoped nonce-key prefix
 * (`kf:hmac-nonce:notify:<nonce>`), distinct from `InternalRunnerGuard`'s
 * (`kf:hmac-nonce:<nonce>`), so the two independent nonce spaces can never
 * collide. Redis outages fail-OPEN for this defence layer only, matching
 * `InternalRunnerGuard`'s posture — the shared-secret + timestamp window
 * remain in force.
 */
@Injectable()
export class NotifyInternalGuard implements CanActivate {
  private readonly logger = new Logger(NotifyInternalGuard.name);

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

    const expectedToken = process.env['NOTIFY_INTERNAL_TOKEN'];
    if (StringUtil.isUndefinedOrBlank(expectedToken)) {
      this.logger.warn('NOTIFY_INTERNAL_TOKEN is not configured — internal endpoint rejects all requests');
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
      this.logger.warn(`NotifyInternalGuard: invalid token from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('Invalid internal token');
    }

    const sig = this.headerStr(request.headers['x-internal-signature']);
    const ts = this.headerStr(request.headers['x-internal-timestamp']);
    const nonce = this.headerStr(request.headers['x-internal-nonce']);
    const sigVersion = this.headerStr(request.headers['x-internal-sig-version']);

    if (!sig || !ts || !nonce) {
      this.logger.warn(`NotifyInternalGuard: HMAC headers missing from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC signature required');
    }

    // Only the v2 signed form is accepted (body-bound + nonce) — mirrors
    // InternalRunnerGuard's RE-1 policy. token-svc's signer only ever emits v2.
    if (sigVersion !== '2') {
      this.logger.warn(`NotifyInternalGuard: rejecting non-v2 HMAC (version=${sigVersion ?? 'absent'}) from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      throw new UnauthorizedException('HMAC verification failed');
    }

    // token-svc signs over the request *pathname* only (see internal-hmac-signer.ts /
    // svc-notify.client.ts — `BILLING_EVENT_PATH`, never a query string). Strip
    // any query/fragment from request.url before verifying so the canonical
    // signed value matches and an attacker cannot perturb the signed material
    // by appending query parameters.
    const signedPath = this.pathnameOf(request.url ?? '/');

    // v2 binds sha256(body); the signer hashed the exact bytes it sent, so we
    // hash the exact bytes we received (req.rawBody). Bodyless requests ⇒ ''.
    const body = request.rawBody ? request.rawBody.toString('utf8') : '';

    const result = verifyInternalHmac(expectedToken as string, request.method ?? 'POST', signedPath, ts, nonce, body, sig);
    if (result !== HmacVerifyResult.VALID) {
      this.logger.warn(`NotifyInternalGuard: HMAC ${result} from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
      // Don't echo the specific result to the caller: EXPIRED vs INVALID is a
      // replay/timing oracle. The detail stays in the WARN log above for ops.
      throw new UnauthorizedException('HMAC verification failed');
    }

    // Replay protection: record the nonce in Redis so that an identical
    // (nonce, body, timestamp) triple cannot be replayed within the skew window.
    // Guard-scoped key prefix keeps this nonce space independent of
    // InternalRunnerGuard's. TTL = max-age window + 1 second so the nonce key
    // always outlives the timestamp window. Redis outages fail-open: the
    // shared-secret + timestamp window remain in force as the primary bound.
    const nonceKey = `kf:hmac-nonce:notify:${nonce}`;
    try {
      const set = await this.redis.set(nonceKey, '1', 'EX', INTERNAL_HMAC_MAX_AGE_SEC + 1, 'NX');
      if (set === null) {
        // NX returned null → key already existed → duplicate nonce within window
        this.logger.warn(`NotifyInternalGuard: replayed nonce from ${request.ip ?? 'unknown'} — ${request.method ?? '?'} ${request.url ?? '?'}`);
        throw new UnauthorizedException('HMAC verification failed');
      }
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      // Redis unavailable — fail-open (log and continue)
      this.logger.warn('NotifyInternalGuard: nonce-store unavailable, skipping replay check', { message: (err as Error).message });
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
