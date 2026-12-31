import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { parseWebhookTimestamp } from '@kineticflux/shared-dto/network';
import { constantTimeStringEqual, verifyHmacSignature } from '@kineticflux/shared-dto/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * ADP signature strategy. Accepts ONE of two paths:
 *   1. `Authorization: Bearer <token>` matches the SecretRef plaintext
 *      (constant-time compare). This is what ADP sends: the person enters the
 *      signing secret as the API key of the webhook in ADP.
 *   2. `X-Adp-Signature: sha256=<hex>` HMAC-verifies against the body.
 *      Not from ADP, but for a sender of the customer's own.
 *
 * ADP also sends `adpx-messageauthentication`: the hex HMAC-SHA256 of the client ID, keyed by the
 * client secret of the ADP project. It is not checked: the trigger does not have that secret, and
 * the value is the same on every delivery and says nothing about the body. (runner-212-03)
 * https://marketplace-cdn.adp.com/dev-portal/pdf/Webhooks
 *
 * Replay protection: when a `timestampHeader` is configured on the trigger,
 * the timestamp is parsed (ISO-8601 or unix-epoch-seconds) and validated
 * against `replayWindowSeconds`. A stale or missing timestamp is rejected
 * BEFORE the HMAC/Bearer check — this is intentional (cheaper than crypto and
 * does not leak whether the signature would have verified).
 *
 * Mirrors the `HmacSha256Strategy` timestamp path exactly — both use
 * `parseWebhookTimestamp` from @kineticflux/shared-dto/network.
 */
@Injectable()
export class AdpSharedSecretStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.ADP_SHARED_SECRET;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const now = args.now ?? Date.now;

    // ── Replay-window check (when timestampHeader is configured) ──────────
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
    }

    // ── Bearer-token path ─────────────────────────────────────────────────
    const auth = args.headers['authorization'] ?? '';
    if (auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice('bearer '.length).trim();
      if (constantTimeStringEqual(args.secret, token)) {
        return { ok: true };
      }
      return { ok: false, reason: 'SIGNATURE_INVALID' };
    }

    // ── HMAC-SHA256 path ──────────────────────────────────────────────────
    const sig = args.headers[args.signatureHeader.toLowerCase()];
    if (!sig) return { ok: false, reason: 'SIGNATURE_INVALID' };
    const ok = verifyHmacSignature({
      secret: args.secret,
      body: args.rawBody,
      header: sig,
    });
    return ok ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
