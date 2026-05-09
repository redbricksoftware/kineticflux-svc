import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { verifyHmacSignature } from '@kineticflux/runner';
import { SignatureStrategy, VerifyArgs, VerifyResult } from './signatureStrategy';

/**
 * Generic HMAC-SHA256 verifier. Body bytes signed verbatim; if a timestamp
 * header is configured, it is included in the signed message as
 * `${timestamp}.${rawBody}` (langflow's outbound shape). When no timestamp
 * header is configured, the signature is over the raw body alone.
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
    const now = args.now ?? Date.now;
    const sig = args.headers[args.signatureHeader.toLowerCase()];

    let signedPayload = args.rawBody;
    if (args.timestampHeader) {
      const tsRaw = args.headers[args.timestampHeader.toLowerCase()];
      if (!tsRaw) {
        return { ok: false, reason: 'SIGNATURE_INVALID' };
      }
      const tsMs = Date.parse(tsRaw);
      if (Number.isNaN(tsMs)) {
        return { ok: false, reason: 'SIGNATURE_INVALID' };
      }
      const driftSec = Math.abs((now() - tsMs) / 1000);
      if (driftSec > args.replayWindowSeconds) {
        return { ok: false, reason: 'REPLAY_WINDOW_EXPIRED' };
      }
      signedPayload = Buffer.concat([
        Buffer.from(`${tsRaw}.`, 'utf8'),
        args.rawBody,
      ]);
    }

    const ok = verifyHmacSignature({
      secret: args.secret,
      body: signedPayload,
      header: sig,
    });
    return ok ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
