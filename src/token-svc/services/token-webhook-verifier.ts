import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies an inbound token-svc webhook signature.
 *
 * token-svc signs the raw JSON body string with HMAC-SHA256 using the
 * per-org secret and sends the result as:
 *   X-Token-Signature: sha256=<lowercase-hex>
 *
 * This function is the exact mirror of token-svc's canonical algorithm
 * (token-svc/src/alerts/services/webhook-signer.ts).
 *
 * @param secret     The per-org HMAC secret (hex string stored in TokenWebhookConfig).
 * @param rawBody    The raw request body as a UTF-8 string (from req.rawBody.toString('utf8')).
 * @param headerValue The full value of the X-Token-Signature header, e.g. "sha256=abc...".
 * @returns true if and only if the signature is valid.
 */
export function verifyWebhookSignature(secret: string, rawBody: string, headerValue: string): boolean {
  // svc-34-F2: fail-closed when the HMAC secret is empty/missing.  An empty
  // key would accept any body whose HMAC-SHA256 matches the empty-keyed
  // signature, so we reject outright rather than verify against a weak key.
  if (!secret || !headerValue) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(headerValue);
  // timingSafeEqual requires identical length buffers.
  return a.length === b.length && timingSafeEqual(a, b);
}
