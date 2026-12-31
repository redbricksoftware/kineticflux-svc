import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { constantTimeStringEqual } from '@kineticflux/shared-dto/crypto';
import { SignatureStrategy, VerifyArgs, VerifyResult, hasNoUsableSecret } from './signatureStrategy.js';

/**
 * Shopify webhook signature verification.
 *
 * Scheme (shopify.dev "Subscribe to webhooks / HTTPS delivery"):
 *
 *   X-Shopify-Hmac-Sha256: <base64 HMAC-SHA256(rawBody, appClientSecret)>
 *
 * BASE64, not hex — the single most common way to get this vendor wrong, and
 * the reason Shopify does not fit the existing `HMAC_SHA256` strategy (which
 * expects a `sha256=<hex>` header).
 *
 * NO TIMESTAMP, THEREFORE NO REPLAY WINDOW
 * ----------------------------------------
 * Shopify sends no signed timestamp, so replay protection is structurally
 * unavailable here: a captured request stays valid until the secret rotates.
 * This is a vendor limitation, not an oversight. `timestampHeader` is `null` in
 * Shopify's override entry and any value passed in `args.timestampHeader` is
 * deliberately IGNORED rather than half-honoured — an unsigned timestamp header
 * is attacker-controlled input, and gating on it would look like replay
 * protection while providing none.
 *
 * Mitigation lives downstream: svc's ingress already dedups on
 * (triggerId, bodyHash) via the claimAccepted partial unique index, and the
 * Shopify trigger surfaces `webhookId` (X-Shopify-Webhook-Id) as the vendor's
 * own stable delivery id for flow-level idempotency.
 *
 * Compare uses `constantTimeStringEqual` (hash-then-timingSafeEqual): unlike
 * Shopify's own sample, which calls `timingSafeEqual` on base64-decoded buffers
 * and THROWS when a malformed header decodes to a different length, this is
 * length-independent and fails closed without throwing.
 */
@Injectable()
export class ShopifyHmacStrategy implements SignatureStrategy {
  readonly id = SignatureStrategyENUM.SHOPIFY_HMAC;

  verify(args: VerifyArgs): VerifyResult {
    // INFO-1: an empty/whitespace-only secret is a misconfiguration, never a
    // credential — reject structurally before any compare. See
    // `hasNoUsableSecret`.
    if (hasNoUsableSecret(args)) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const presented = args.headers[args.signatureHeader.toLowerCase()];
    if (!presented) return { ok: false, reason: 'SIGNATURE_INVALID' };

    const expected = createHmac('sha256', args.secret).update(args.rawBody).digest('base64');
    return constantTimeStringEqual(expected, presented) ? { ok: true } : { ok: false, reason: 'SIGNATURE_INVALID' };
  }
}
