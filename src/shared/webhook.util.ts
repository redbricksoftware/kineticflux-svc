/**
 * Shared webhook utilities used by both inbound (triggers/) and outbound
 * (webhookOutbound/) paths.
 */

/**
 * Redacts a webhook signature header value for storage in delivery logs.
 *
 * Keeps the algorithm prefix up to and including `=` (e.g. `sha256=`) and
 * replaces the rest with `…` so the delivery log shows the algorithm family
 * without exposing the full HMAC value (which would let anyone who reads the
 * log replay authenticated webhook calls).
 *
 * @example
 *   redactSignatureHeader('sha256=deadbeef1234')  // → 'sha256=…'
 *   redactSignatureHeader('hmac-sha512=abc123')   // → 'hmac-sha512=…'
 *   redactSignatureHeader('noequalssign')          // → '…'
 */
export function redactSignatureHeader(value: string): string {
  const eqIdx = value.indexOf('=');
  if (eqIdx < 0) return '…';
  return `${value.slice(0, eqIdx + 1)}…`;
}
