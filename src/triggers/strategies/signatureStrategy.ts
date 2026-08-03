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
   * Expected `aud` claim, for the token-bearing strategies (today: only
   * `MONDAY_JWT`). `aud` is the *only* thing binding a vendor-minted bearer
   * token to ONE endpoint, so without it a token minted for any other endpoint
   * of the same vendor app verifies here.
   *
   * ENFORCED-WHEN-CONFIGURED: a non-empty string makes the audience check
   * mandatory; `undefined`/`null`/`''` skips it (and the strategy documents the
   * residual). It is deliberately optional rather than required because
   * NOTHING SETS IT YET.
   *
   * TODO(SEC-MONDAY-AUD) — what must be plumbed to make this mandatory:
   *   1. shared-dto: add `expectedAudience?: string | null` to
   *      `WebhookTriggerConfig` (`src/triggers/webhookTriggerConfig.ts`) and
   *      to `WebhookTriggerConfigDTO` (`@IsOptional() @IsString()`), defaulting
   *      to `null` in `DEFAULT_WEBHOOK_TRIGGER_CONFIG`.
   *   2. svc: populate it for `monday.monday_webhook_trigger` — monday puts the
   *      registered webhook URL in `aud`, so the value is this trigger's own
   *      ingress URL (`${PUBLIC_BASE_URL}/webhooks/${flowId}/${triggerId}`),
   *      which is only known at Trigger-row creation time. That is
   *      `buildConnectorWebhookExtraConfig` in
   *      `src/triggers/services/connectorWebhookTriggers.ts` (owned elsewhere;
   *      it needs the trigger id, which it does not currently receive) plus a
   *      backfill for already-provisioned rows (see MED-4).
   *   3. svc: `WebhookIngressService.ingress` passes `expectedAudience:
   *      cfg.expectedAudience ?? null` into `signatures.verify(...)`.
   * Until (1)-(3) land, monday tokens minted for a DIFFERENT endpoint of the
   * same monday app are accepted. Tracked in the 2026-08-03 trigger-workstream
   * security review, HIGH-2.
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
