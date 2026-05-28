/**
 * Classifies a JIT token-mint failure (audit M16).
 *
 * The vendor token services (Marketo/PayPal/SFMC/Paylocity/Cvent/Coupa) throw a
 * plain Error whose message encodes the failure cause:
 *   - "Unable to reach …"          → transport/network failure  (transient)
 *   - "returned HTTP 5xx"          → upstream IdP outage          (transient)
 *   - "returned HTTP 4xx" / other  → genuine invalid-cred/config  (caller's fault)
 *
 * Transient failures should map to 503 (retryable) so a downstream run retries
 * rather than permanently failing on a momentary IdP blip; genuine credential
 * problems stay 400.
 *
 * Lives in its own module (no NestJS/runner imports) so it is unit-testable
 * without booting the runner-laden ConnectorInstanceInternalService.
 */
export function isTransientMintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Unable to reach/i.test(msg) || /\bHTTP 5\d{2}\b/.test(msg) || /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|timeout)\b/i.test(msg);
}
