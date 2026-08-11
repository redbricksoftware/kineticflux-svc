import { SignatureStrategyENUM } from '@kineticflux/shared-dto';

/** Sub-result of `verify()` carrying enough detail for the audit log. */
export type VerifyResult = { ok: true; reason?: 'NO_SIGNATURE_STRATEGY' } | { ok: false; reason: 'SIGNATURE_INVALID' | 'REPLAY_WINDOW_EXPIRED' };

export interface VerifyArgs {
  /** Plaintext signing secret resolved from Vault. May be empty for `NONE`. */
  secret: string;
  /** Raw request body bytes. NEVER pre-parsed — signature is over bytes. */
  rawBody: Buffer;
  /** Request headers (lowercased keys). */
  headers: Record<string, string>;
  /** Optional header carrying the request timestamp; null disables replay check. */
  timestampHeader: string | null;
  /** Replay window in seconds (defaults checked by caller). */
  replayWindowSeconds: number;
  /** Signature header name. */
  signatureHeader: string;
  /**
   * The canonical public URL of THIS ingress endpoint, derived per-request.
   *
   * Consumed by every strategy whose scheme binds a delivery to one endpoint,
   * which is two distinct shapes today:
   *
   *  - `MONDAY_JWT` reads it as the expected `aud` claim. `aud` is the *only*
   *    thing binding a vendor-minted bearer token to ONE endpoint, so without
   *    it a token minted for any other endpoint of the same vendor app
   *    verifies here. ENFORCED-WHEN-CONFIGURED: a non-empty string makes the
   *    audience check mandatory; `undefined`/`null`/`''` skips it.
   *  - `HUBSPOT_V3` puts it INSIDE the signed message (HubSpot signs
   *    `method + requestUri + body + timestamp`), and REFUSES to verify
   *    without it — for a scheme whose whole point is the endpoint binding,
   *    falling back to body-only signing would silently discard the property.
   *
   * The two differ on the empty case on purpose: skipping an optional extra
   * check is safe, while dropping the URI out of an HMAC changes what is being
   * verified. Both are unit-testable without an ambient base URL — on the real
   * ingress path the value is ALWAYS populated.
   *
   * SEC-MONDAY-AUD — PLUMBED (2026-08-03). `WebhookIngressService.ingress`
   * passes `webhookIngressUrl(trigger.flowId, trigger.triggerId)`, i.e.
   * `${PUBLIC_BASE_URL}/webhooks/${flowId}/${triggerId}`, on every verify.
   *
   * The value is DERIVED per-request, not persisted: monday's `aud` is the
   * registered webhook URL, which is exactly the route the request arrived on,
   * so deriving it makes drift structurally impossible and needs no shared-dto
   * field, no `WebhookTriggerConfig` column and no backfill for
   * already-provisioned rows. Full rationale — including why the originally
   * sketched "persist it at row creation" route is worse — is on
   * `src/triggers/services/webhookIngressUrl.ts`.
   */
  expectedAudience?: string | null;
  /** Time provider — injected for testability. */
  now?: () => number;
}

export interface SignatureStrategy {
  readonly id: SignatureStrategyENUM;
  verify(args: VerifyArgs): VerifyResult;
}

/**
 * Structural empty-secret guard — every secret-consuming strategy calls this
 * FIRST (INFO-1, 2026-08-03 trigger-workstream security review).
 *
 * WHY THIS EXISTS AS A REAL GUARD AND NOT JUST A TEST
 * --------------------------------------------------
 * Several strategy specs carried a "rejects an empty secret" case that only
 * asserted a fixture signature (minted under the REAL secret) fails to verify
 * when `secret: ''`. That is true of any wrong secret and proved nothing about
 * empty ones. What the specs implied — that an empty secret can never verify —
 * was NOT true of the implementations:
 *
 *   - every HMAC strategy happily keys `createHmac('sha256', '')`, so a caller
 *     who knows the stored secret is empty can compute a signature that
 *     verifies;
 *   - `AdpSharedSecretStrategy`'s bearer arm was worse — `Authorization:
 *     "Bearer "` yields an empty token, and `constantTimeStringEqual('', '')`
 *     is `true`, i.e. an outright bypass.
 *
 * `WebhookIngressService` does reject an unresolvable/empty secret before
 * `verify()` is ever reached, and that remains the primary control. This is
 * defense in depth at the class boundary: these strategies are public,
 * independently constructible verifiers, and "an empty secret authenticates
 * nobody" should hold at the class, not only at today's one caller.
 *
 * Whitespace-only counts as empty: no vendor mints such a secret, and it is
 * the same misconfiguration wearing a different mask. The check trims only for
 * the DECISION — the secret itself is always used verbatim.
 */
export function hasNoUsableSecret(args: VerifyArgs): boolean {
  return typeof args.secret !== 'string' || args.secret.trim().length === 0;
}
