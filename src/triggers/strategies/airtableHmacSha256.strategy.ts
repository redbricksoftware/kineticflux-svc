import { Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/runner/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Airtable webhook signature strategy.
 *
 * Airtable signs every notification with `X-Airtable-Content-MAC:
 * hmac-sha256=<hex>` — HMAC-SHA256 over the raw request body, but with two
 * differences from svc's default HmacSha256Strategy (confirmed against
 * Airtable's own webhooks-overview docs, not just community threads):
 *
 * 1. Header prefix is `hmac-sha256=`, not `sha256=`.
 * 2. The stored secret is Airtable's own `macSecretBase64` (returned once by
 *    `POST /bases/{baseId}/webhooks`) and MUST be base64-DECODED to raw bytes
 *    before being used as the HMAC key — using the base64 text itself as the
 *    key produces a different (wrong) digest.
 *
 * No timestamp header exists in Airtable's scheme — `args.timestampHeader`
 * is expected to be null for this strategy (enforced by the
 * `airtable.airtable_webhook_trigger` override in `connectorWebhookTriggers.ts`,
 * not re-validated here to keep this class a pure verifier).
 */
@Injectable()
export class AirtableHmacSha256Strategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.AIRTABLE_HMAC_SHA256;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const presented = args.headers[args.signatureHeader.toLowerCase()];
    if (!presented) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const keyBytes = Buffer.from(args.secret, 'base64');
    const digestHex = createHmac('sha256', keyBytes).update(args.rawBody).digest('hex');
    const expected = `hmac-sha256=${digestHex}`;

    return constantTimeStringEqual(expected, presented) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
