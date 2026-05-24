import { createHmac, timingSafeEqual } from 'node:crypto';

export interface VerifyGitHubWebhookArgs {
  rawBody: string;
  /** Value of the `X-Hub-Signature-256` header, e.g. `sha256=<hex>`. */
  signature: string;
  secret: string;
}

/**
 * Verify a GitHub webhook delivery.
 *
 * GitHub signs each delivery with HMAC-SHA256 using the webhook secret:
 *   `X-Hub-Signature-256: sha256=<hex-digest>`
 *
 * GitHub does NOT include a timestamp in its signature — the signing string
 * is simply the raw body. Replay protection relies on the unique payload
 * content (delivery ID, event ID, etc.) rather than a replay window.
 *
 * Uses `timingSafeEqual` for constant-time comparison to prevent
 * timing-based secret extraction.
 *
 * Returns `false` if:
 *   - the `signature` header is missing or malformed (not `sha256=...`)
 *   - the HMAC does not match
 */
export function verifyGitHubWebhook({ rawBody, signature, secret }: VerifyGitHubWebhookArgs): boolean {
  if (!signature || !signature.startsWith('sha256=')) return false;

  const providedHex = signature.slice('sha256='.length);

  const expected = createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest();

  let provided: Buffer;
  try {
    provided = Buffer.from(providedHex, 'hex');
  } catch {
    return false;
  }

  if (provided.length !== expected.length || provided.length === 0) return false;

  return timingSafeEqual(provided, expected);
}
