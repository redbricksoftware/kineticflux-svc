import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

/**
 * SVC-QUAL-004: throw this (instead of a plain Error) to mark a token-mint
 * failure as transient/retryable WITHOUT depending on isTransientMintError's
 * message-regex happening to match the throw site's exact wording. The
 * regex classification below is fragile-by-construction — it silently
 * mis-classifies any vendor whose error prose doesn't happen to contain one
 * of the sentinel phrases (confirmed for Coupa's "Cannot reach Coupa at
 * instance ..." and OneLogin's "Cannot reach OneLogin at subdomain ..." 5xx
 * messages, neither of which matched). Prefer this class for new/updated
 * throw sites; the regex remains for the vendors not yet migrated.
 *
 * It is a 503 itself, so a run is also tried again where nothing classifies it (svc-030-07).
 */
export class TransientMintError extends ServiceUnavailableException {
  constructor(message: string) {
    super(message);
    this.name = 'TransientMintError';
  }
}

/** The stored sign-in is over at the vendor, so that only a person can renew it. */
export class SignInEndedException extends BadRequestException {}

/**
 * The error for a refusal by a token endpoint: transient when a later try can succeed. `answer` is the body of a
 * refused renewal. Only `invalid_grant` speaks of the sign-in (RFC 6749, 5.2); any other refusal can be a mistake
 * of ours, such as a wrong secret of our app, and ends when that is corrected.
 */
export function mintErrorForStatus(status: number, message: string, answer?: unknown): TransientMintError | BadRequestException {
  if (status >= 500 || status === 429 || status === 408) return new TransientMintError(message);
  const isOver = typeof answer === 'object' && answer !== null && (answer as { error?: unknown }).error === 'invalid_grant';
  return isOver ? new SignInEndedException(message) : new BadRequestException(message);
}

/** Whether this, or what it was made from, is a {@link SignInEndedException}. */
export function isSignInEnded(err: unknown): boolean {
  for (let at = err; at instanceof Error; at = at.cause) if (at instanceof SignInEndedException) return true;
  return false;
}

/**
 * Classifies a JIT token-mint failure (audit M16).
 *
 * The vendor token services (Marketo/PayPal/SFMC/Paylocity/Cvent/Coupa) throw a
 * plain Error whose message encodes the failure cause:
 *   - "Unable to reach …"          → transport/network failure  (transient)
 *   - "returned HTTP 5xx" / 429    → upstream IdP outage or limit (transient)
 *   - "returned HTTP 4xx" / other  → genuine invalid-cred/config  (caller's fault)
 *
 * Transient failures should map to 503 (retryable) so a downstream run retries
 * rather than permanently failing on a momentary IdP blip; genuine credential
 * problems stay 400.
 *
 * Lives in its own module (no runner imports) so it is unit-testable
 * without booting the runner-laden ConnectorInstanceInternalService.
 */
export function isTransientMintError(err: unknown): boolean {
  if (err instanceof TransientMintError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /Unable to reach/i.test(msg) || /\bHTTP (?:429|5\d{2})\b/.test(msg) || /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|timeout)\b/i.test(msg);
}
