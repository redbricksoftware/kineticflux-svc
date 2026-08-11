import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { constantTimeStringEqual } from '@kineticflux/runner/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Generic HMAC-**SHA1** verifier, hex-encoded, `sha1=` prefix — the legacy
 * `X-Hub-Signature` wire format.
 *
 * Wire shape: `sha1=<hex hmacSha1(secret, signedPayload)>`. Body bytes signed
 * verbatim; if a timestamp header is configured the signed payload becomes
 * `${timestamp}.${rawBody}` (same convention as `HmacSha256Strategy`), though
 * this strategy's only current caller configures none — Intercom sends no
 * timestamp header.
 *
 * WHY SHA-1 EXISTS HERE AT ALL
 * ----------------------------
 * SHA-1 is collision-broken and would never be chosen for a new scheme. It is
 * implemented because Intercom SIGNS WITH IT and documents no alternative
 * (developers.intercom.com — "the hexadecimal (40-byte) representation of a
 * SHA-1 signature computed using the HMAC algorithm as defined in RFC2104",
 * keyed by the app's `client_secret`, verified 2026-08-10). Verifying what the
 * vendor actually sends is the only way to authenticate their deliveries; the
 * alternative is not "a stronger check" but "no check", i.e. the
 * `signatureStrategy: NONE` downgrade the trigger security review calls out as
 * the dangerous escape hatch.
 *
 * The property that matters here is HMAC's, not the bare hash's: HMAC-SHA1 has
 * no practical forgery attack, and collision resistance is not what an attacker
 * would need to break. Still, this member is deliberately SEPARATE from the
 * SHA-256 shape members rather than a `digest` parameter on one class — nothing
 * can be routed to the weaker digest by editing a config value; it takes a new
 * override-table entry naming `HMAC_SHA1` explicitly, with vendor documentation
 * in hand. Retire this the day Intercom ships an X-Hub-Signature-256.
 *
 * Everything else matches the rest of this directory: empty-secret rejection
 * first, raw bytes (never a re-serialized body), `constantTimeStringEqual` for
 * the compare, and no fail-open path.
 */
@Injectable()
export class HmacSha1Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA1;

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

    const mac = createHmac('sha1', args.secret).update(signedPayload).digest('hex');
    const expected = `sha1=${mac}`;
    return constantTimeStringEqual(expected, sig) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
