import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { verifyHmacSignature } from '@kineticflux/runner/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Generic HMAC-SHA256 verifier. Body bytes signed verbatim; if a timestamp
 * header is configured, it is included in the signed message as
 * `${timestamp}.${rawBody}` (langflow's outbound shape). When no timestamp
 * header is configured, the signature is over the raw body alone.
 *
 * Timestamp format: accepts BOTH ISO-8601 datetimes AND unix-epoch-seconds
 * integer strings (the Stripe/Slack convention), via the Foundation
 * `parseWebhookTimestamp` helper. `Date.parse` alone rejected epoch-seconds
 * (e.g. '1717689600' parsed as NaN), silently failing legitimate senders.
 *
 * Replay window: timestamp must be within `replayWindowSeconds` of the
 * current clock. Outside that window we return `REPLAY_WINDOW_EXPIRED`
 * without computing the HMAC — this is intentional (cheaper than HMAC and
 * doesn't leak whether the signature would have verified).
 */
@Injectable()
export class HmacSha256Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.HMAC_SHA256;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;
    const sig = args.headers[args.signatureHeader.toLowerCase()];

    // No signature header at all → fail fast, before the timestamp gate or any
    // HMAC work. Same `SIGNATURE_INVALID` outcome `verifyHmacSignature` would
    // produce for a missing header, surfaced explicitly (clarity + skips the
    // drift computation), mirroring the "reject without computing the HMAC"
    // approach used by the replay-window gate below.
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

    const ok = verifyHmacSignature({
      secret: args.secret,
      body: signedPayload,
      header: sig,
    });
    return ok ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
