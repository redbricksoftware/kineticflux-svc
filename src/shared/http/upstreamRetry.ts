/**
 * RES-SVC-14: shared helpers for the two downstream proxies (eval-svc,
 * token-svc). Both hand-rolled the same `toHttp`/`fromUpstream` pair and had
 * already drifted apart; these are the pieces the audit required BOTH to grow,
 * kept in one place so the next divergence is a compile error rather than a
 * silent behavioural gap.
 */

/** Nest has no `TooManyRequestsException`; 429 is thrown as a raw HttpException. */
export const TOO_MANY_REQUESTS = 429;

/**
 * Read an upstream `Retry-After` header as whole seconds.
 *
 * Only the delta-seconds form is honoured. The HTTP-date form is legal but
 * neither service emits it, and mis-parsing a date into a wild number would be
 * worse than omitting the hint — so an unparseable value yields `undefined`
 * and the response simply carries no `Retry-After`.
 *
 * The rate limits of token-svc have names, which its throttler adds to the header:
 * it never sends the plain one. (svc-936-07)
 */
export function parseRetryAfterSeconds(headers: unknown): number | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  // Axios lowercases response header keys, but a synthesized response (the
  // stream path builds one) may not — check both.
  const bag = headers as Record<string, unknown>;
  const raw = bag['retry-after'] ?? bag['Retry-After'] ?? bag['retry-after-admin'] ?? bag['retry-after-org'];
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.ceil(n);
}

/**
 * Caller-facing detail for a gateway-class error (502/503/504).
 *
 * Two things it deliberately does:
 *  - carries `message` INSIDE the object. Nest drops the description when the
 *    first constructor argument is an object, so a UI reading `err.message`
 *    rendered nothing on exactly the failures users most need explained.
 *  - omits `upstreamPath`. Those paths are org-scoped and carry UUIDs, and the
 *    exception filter's UUID redaction only runs in production-like envs. The
 *    path belongs in the log line, not the response body.
 */
export function gatewayDetail(message: string): { message: string } {
  return { message };
}
