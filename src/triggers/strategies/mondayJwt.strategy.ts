import { Injectable } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { MAX_TOLERANCE_SECONDS } from './tsV1Hmac.strategy.js';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/** Pinned algorithm — see verifyAccessToken.ts for why this must never be caller-controlled. */
const MONDAY_JWT_ALGORITHM = 'HS256' as const;

/** Freshness bound when the trigger row carries no usable `replayWindowSeconds`. */
const DEFAULT_MAX_AGE_SECONDS = 300;

/** Deployment-wide override, for remediating clock skew without editing trigger rows. */
const MAX_AGE_ENV_VAR = 'KF_MONDAY_JWT_MAX_AGE_SECONDS';

/**
 * monday.com board-webhook signature strategy.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS STRATEGY AUTHENTICATES THE SENDER, NOT THE BODY.
 * ─────────────────────────────────────────────────────────────────────────────
 * Every OTHER strategy in this directory computes an HMAC over `args.rawBody`,
 * so a verified request proves *these exact bytes* came from the vendor. monday
 * does not sign the body at all: it puts an HS256 JWT (signed with the monday
 * App's Signing Secret) in the `Authorization` header, carrying
 * `aud`/`exp`/`iat`/`accountId`/`userId` claims. `args.rawBody` is therefore
 * UNUSED here, and that is not an oversight — there is nothing body-derived to
 * verify.
 *
 * The security consequence is concrete and must not be forgotten by whoever
 * touches this next: anyone who obtains one valid monday JWT (a proxy log,
 * another endpoint of the same monday app, a customer's own receiver) can
 * present it here **with a body of their choosing**. The token proves "monday
 * app X emitted a webhook", never "monday emitted THIS payload". That is a
 * strictly weaker property than the rest of this directory provides, and it is
 * why the three bounds below are load-bearing rather than nice-to-have:
 *
 *   1. `exp` is REQUIRED. `jsonwebtoken.verify` only checks `exp` when the
 *      claim is present, so a token minted without one used to verify forever.
 *      A token with no `exp` is rejected outright.
 *   2. `iat` is REQUIRED and the token's age is bounded by
 *      {@link resolveMaxAgeSeconds} (env → per-trigger `replayWindowSeconds` →
 *      300s, clamped to `MAX_TOLERANCE_SECONDS`). `Math.abs` also rejects
 *      future-dated tokens, matching every other strategy here. This bounds the
 *      replay window even when monday mints a long-lived `exp`.
 *   3. `aud` is verified WHEN CONFIGURED (`args.expectedAudience`). `aud` is
 *      monday's only binding of a token to one endpoint; the App Signing Secret
 *      is shared by every webhook that app creates for every customer, so
 *      without `aud` a token minted for a DIFFERENT tenant's endpoint of the
 *      same app verifies here. SEC-MONDAY-AUD is now PLUMBED: every real
 *      delivery arrives with `expectedAudience` set to this trigger's own
 *      ingress URL (`WebhookIngressService` → `webhookIngressUrl`), so the
 *      check is effectively mandatory in production. It stays
 *      enforced-WHEN-configured at this layer only so the strategy can be
 *      unit-tested without an ambient base URL.
 *
 * `timestampHeader`/`replayWindowSeconds` are not read as a header pair: the
 * JWT's own `iat`/`exp` are the freshness check (surfaced as
 * `REPLAY_WINDOW_EXPIRED`, matching the semantics every other strategy uses for
 * "too old, reject without ambiguity about what failed"). `replayWindowSeconds`
 * is reused only as the max-age bound.
 *
 * KNOWN GAP (see monday-webhook.trigger.ts + the T-C batch report): monday
 * only sends this JWT when the webhook was created via an app/integration
 * OAuth token, not via a plain personal API token (kineticflux's current
 * monday connector credential shape). This strategy is implemented and
 * correct, but is not yet exercised by a working monday integration.
 */
@Injectable()
export class MondayJwtStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.MONDAY_JWT;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const raw = args.headers[args.signatureHeader.toLowerCase()];
    if (!raw) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const token = raw.toLowerCase().startsWith('bearer ') ? raw.slice('bearer '.length).trim() : raw.trim();
    if (!token) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;
    const nowSeconds = Math.floor(now() / 1000);
    const expectedAudience = typeof args.expectedAudience === 'string' && args.expectedAudience.length > 0 ? args.expectedAudience : null;

    let payload: jwt.JwtPayload;
    try {
      // `clockTimestamp` (SECONDS) keeps `exp` evaluation on the same injected
      // clock the rest of this directory uses, instead of jsonwebtoken's own
      // Date.now() — otherwise a test-injected `now` would be silently ignored.
      const decoded = jwt.verify(token, args.secret, {
        algorithms: [MONDAY_JWT_ALGORITHM],
        clockTimestamp: nowSeconds,
        ...(expectedAudience !== null ? { audience: expectedAudience } : {}),
      });
      // A `string` payload is a non-JSON JWT: no claims at all, so no `exp`.
      if (typeof decoded !== 'object' || decoded === null) return { ok: false, reason: 'SIGNATURE_INVALID' };
      payload = decoded;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
      }
      // Includes `JsonWebTokenError: jwt audience invalid` — a token minted for
      // another endpoint is an authentication failure, not a staleness one.
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }

    // `exp` is not optional here even though jsonwebtoken treats it as such:
    // an unexpiring bearer token against an unsigned body is indefinite
    // unauthenticated flow-run invocation.
    if (typeof payload.exp !== 'number') return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };

    // `iat` bounds total age independently of whatever `exp` the sender chose.
    if (typeof payload.iat !== 'number') return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    if (Math.abs(nowSeconds - payload.iat) > this.resolveMaxAgeSeconds(args)) {
      return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
    }

    return { ok: true };
  }

  /** Same precedence as {@link ZoomSignatureStrategy}: env → persisted config → default. */
  private resolveMaxAgeSeconds(args: VerifyArgs): number {
    const raw = process.env[MAX_AGE_ENV_VAR];
    if (raw !== undefined && raw.trim() !== '') {
      return Math.min(posIntEnv(raw, DEFAULT_MAX_AGE_SECONDS, 1), MAX_TOLERANCE_SECONDS);
    }
    const configured = args.replayWindowSeconds;
    if (Number.isFinite(configured) && configured >= 1) {
      return Math.min(Math.floor(configured), MAX_TOLERANCE_SECONDS);
    }
    return DEFAULT_MAX_AGE_SECONDS;
  }
}
