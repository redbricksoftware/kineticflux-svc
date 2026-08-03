import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { constantTimeStringEqual } from '@kineticflux/runner/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Generic HMAC-SHA256 verifier, base64-encoded, `sha256=` prefix.
 *
 * Wire shape: `sha256=<base64 hmacSha256(secret, signedPayload)>`. Body bytes
 * signed verbatim; if a timestamp header is configured, the signed payload
 * becomes `${timestamp}.${rawBody}` (same convention as `HmacSha256Strategy`).
 * When no timestamp header is configured (the Typeform case — Typeform has no
 * replay-window header), the signature is over the raw body alone.
 *
 * Differs from `HmacSha256Strategy` ONLY in the digest encoding (base64 vs
 * hex) — `verifyHmacSignature`/`signHmacSha256` in `@kineticflux/runner/crypto`
 * hard-code hex, so this strategy computes its own HMAC rather than reusing
 * those helpers, but still reuses `constantTimeStringEqual` for the safe
 * (length-independent, digest-of-digest) comparison.
 *
 * Introduced for Typeform's `Typeform-Signature` header (connector depth
 * campaign, trigger workstream T-B, 2026-08-02). Shape-named rather than
 * vendor-named — any future vendor using base64 HMAC-SHA256 with this exact
 * `sha256=` prefix convention reuses this strategy via a new override entry,
 * not a new class.
 */
@Injectable()
export class HmacSha256Base64Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256_BASE64;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;
    const sig = args.headers[args.signatureHeader.toLowerCase()];

    // No signature header at all → fail fast, before the timestamp gate or
    // any HMAC work — mirrors HmacSha256Strategy's "reject without computing
    // the HMAC" approach.
    if (!sig) {
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }

    let signedPayload = args.rawBody;
    if (args.timestampHeader) {
      const tsRaw = args.headers[args.timestampHeader.toLowerCase()];
      if (!tsRaw) {
        return { ok: false, reason: 'SIGNATURE_INVALID' };
      }
      const tsMs = parseWebhookTimestamp(tsRaw);
      if (tsMs === null) {
        return { ok: false, reason: 'SIGNATURE_INVALID' };
      }
      const driftSec = Math.abs((now() - tsMs) / 1000);
      if (driftSec > args.replayWindowSeconds) {
        return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
      }
      signedPayload = Buffer.concat([Buffer.from(`${tsRaw}.`, 'utf8'), args.rawBody]);
    }

    const mac = createHmac('sha256', args.secret).update(signedPayload).digest('base64');
    const expected = `sha256=${mac}`;
    return constantTimeStringEqual(expected, sig) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
