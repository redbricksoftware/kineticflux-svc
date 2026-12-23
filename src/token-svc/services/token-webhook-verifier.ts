import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies an inbound token-svc webhook signature.
 *
 * token-svc signs the raw JSON body string with HMAC-SHA256 using the
 * per-org secret and sends the result as:
 *   X-KF-Signature: sha256=<lowercase-hex>
 *
 * This function is the exact mirror of what token-svc signs with,
 * `signWebhookBody` of shared-dto.
 *
 * @param secret     The per-org HMAC secret (hex string stored in TokenWebhookConfig).
 * @param rawBody    The raw request body as a UTF-8 string (from req.rawBody.toString('utf8')).
 * @param headerValue The full value of the X-KF-Signature header, e.g. "sha256=abc...".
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

/** How far the time of a request may be from ours, in either direction. */
export const TOKEN_WEBHOOK_TOLERANCE_MS = 5 * 60_000;

/**
 * Verifies `X-KF-Signature-V2`, which covers the time a request was sent and the id of
 * its event as well as the body, so that a recorded request is good for five minutes
 * and not for ever (svc-931-01). The signed text cannot be a body of the first form,
 * which is a JSON object.
 */
export function verifyTimestampedWebhook(secret: string, rawBody: string, request: { timestamp: string; eventId: string; signature: string }, now = Date.now()): 'valid' | 'invalid' | 'expired' {
  const { timestamp, eventId, signature } = request;
  if (!/^\d{1,12}$/.test(timestamp) || !eventId) return 'invalid';
  if (!verifyWebhookSignature(secret, `v2.${timestamp}.${eventId}.${rawBody}`, signature)) return 'invalid';
  return Math.abs(now - Number(timestamp) * 1000) <= TOKEN_WEBHOOK_TOLERANCE_MS ? 'valid' : 'expired';
}
