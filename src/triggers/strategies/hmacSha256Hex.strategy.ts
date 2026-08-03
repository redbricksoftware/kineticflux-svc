import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { constantTimeStringEqual } from '@kineticflux/runner/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Generic HMAC-SHA256 verifier, hex-encoded, NO prefix.
 *
 * Wire shape: the header value IS the raw hex digest —
 * `<hex hmacSha256(secret, signedPayload)>`, nothing prepended. This differs
 * from `HmacSha256Strategy` (which hard-codes the `sha256=` prefix via
 * `verifyHmacSignature`/`signHmacSha256`) ONLY in the absence of that prefix,
 * so it needs its own HMAC computation rather than reusing those helpers —
 * but still reuses `constantTimeStringEqual` for the safe comparison.
 *
 * Body bytes signed verbatim; if a timestamp header is configured, the signed
 * payload becomes `${timestamp}.${rawBody}` (same convention as
 * `HmacSha256Strategy`), though neither of this strategy's current callers
 * configure one.
 *
 * Introduced for the connector depth campaign (trigger workstream T-B,
 * 2026-08-02) for Linear's `Linear-Signature` header (hex HMAC-SHA256 of the
 * raw body, verified against linear.app/developers/webhooks). Shape-named
 * rather than vendor-named — any future vendor using this exact wire format
 * (hex digest, no prefix, no timestamp) reuses it via a new override entry,
 * not a new class.
 *
 * ClickUp uses the byte-identical wire format (`X-Signature`, hex, no prefix)
 * and was ORIGINALLY going to share this strategy too, but ClickUp's
 * webhook-create API never accepts a caller-supplied secret (always
 * vendor-generated, returned once in the create response) while this
 * platform's Trigger signing secret is likewise always server-generated with
 * no accept-a-custom-value path — two one-way generators can never agree on
 * a shared secret, so ClickUp's webhook trigger was skipped, not shipped.
 * Left here as a reminder should ClickUp's API or this platform's secret
 * model change: at that point ClickUp reuses this class via a plain override
 * entry, exactly as Linear does.
 */
@Injectable()
export class HmacSha256HexStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256_HEX;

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

    const expected = createHmac('sha256', args.secret).update(signedPayload).digest('hex');
    return constantTimeStringEqual(expected, sig) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
