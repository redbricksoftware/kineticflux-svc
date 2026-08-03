import { Injectable } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy.js';

/** Pinned algorithm — see verifyAccessToken.ts for why this must never be caller-controlled. */
const MONDAY_JWT_ALGORITHM = 'HS256' as const;

/**
 * monday.com board-webhook signature strategy.
 *
 * Unlike every other strategy in this directory, monday does NOT sign the
 * request body — it places a JWT in the `Authorization` header (HS256,
 * signed with the monday App's Signing Secret), carrying `aud`/`exp`/`iat`/
 * `accountId`/`userId` claims. Verification here checks the signature and
 * expiry only; `aud` (which would need to equal this trigger's own dynamic
 * ingress URL) is not currently checked — `VerifyArgs` carries no request
 * URL, and adding one is a residual noted in the T-C batch report, not a
 * blocker for the signature check itself.
 *
 * `rawBody`/`timestampHeader`/`replayWindowSeconds` are unused: the JWT's own
 * `exp` claim is the freshness check (surfaced as `REPLAY_WINDOW_EXPIRED`,
 * matching the semantics every other strategy uses for "too old, reject
 * without ambiguity about what failed").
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
    const raw = args.headers[args.signatureHeader.toLowerCase()];
    if (!raw) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const token = raw.toLowerCase().startsWith('bearer ') ? raw.slice('bearer '.length).trim() : raw.trim();
    if (!token) return { ok: false, reason: 'SIGNATURE_INVALID' };

    try {
      jwt.verify(token, args.secret, { algorithms: [MONDAY_JWT_ALGORITHM] });
      return { ok: true };
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
      }
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }
  }
}
