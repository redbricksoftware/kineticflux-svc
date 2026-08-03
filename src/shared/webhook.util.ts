/**
 * Shared webhook utilities used by both inbound (triggers/) and outbound
 * (webhookOutbound/) paths.
 */

import { createHash } from 'node:crypto';

/**
 * Longest prefix that can plausibly be a *scheme token* rather than signature
 * material. The longest real one across the 12 vendors we verify today is
 * `hmac-sha256` (11 chars); 16 leaves headroom without ever admitting a
 * base64 digest (44 chars for SHA-256) or a hex one (64).
 */
const MAX_SCHEME_TOKEN_LENGTH = 16;

/**
 * A scheme token must be followed by at least this much material for the `=`
 * to have been a DELIMITER rather than base64 padding. Shopify's
 * `…LU26LyPQ=` has 0-1 chars after its (padding) `=`; every real
 * `scheme=<digest>` has ≥ 40.
 */
const MIN_REDACTED_TAIL_LENGTH = 8;

/** Scheme tokens are algorithm labels: `t`, `v0`, `sha256`, `hmac-sha256`. */
const SCHEME_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** 32 bits — enough to correlate two deliveries, far too little to replay one. */
const FINGERPRINT_HEX_CHARS = 8;

/**
 * Non-reversible correlation fingerprint of a header value.
 *
 * NEVER an authentication value: it is a truncated digest of attacker-supplied
 * input and must not be compared against anything to make a trust decision.
 * Its only job is letting an operator answer "is this the same signature as
 * the delivery five minutes ago?" from the audit log without the log holding
 * anything replayable. The domain-separation prefix keeps it from matching a
 * digest computed anywhere else in the system.
 */
function fingerprintSignature(value: string): string {
  return createHash('sha256').update(`kf-webhook-sig-fingerprint-v1:${value}`, 'utf8').digest('hex').slice(0, FINGERPRINT_HEX_CHARS);
}

/**
 * Redacts a webhook signature header value for storage in delivery logs.
 *
 * The full value must never be stored: `webhook_deliveries` already holds the
 * body hash, so a stored signature hands anyone with read access to that table
 * (DBA, backup, dev `db` MCP) a replayable `(body, signature)` pair — and for
 * the `API_KEY` strategy (GitLab) the header value simply *is* the secret.
 *
 * SHAPE-AGNOSTIC BY DESIGN (2026-08-03 trigger-workstream security review,
 * MED-1 + INFO-4). The previous implementation kept everything up to and
 * including the FIRST `=`, assuming `=` was always a scheme delimiter. It is
 * not: Shopify's `X-Shopify-Hmac-Sha256` is a bare base64 digest whose only
 * `=` is trailing padding, so the whole digest was written to the log — for
 * the one vendor that also has no replay window. The rule is now positional
 * and bounded rather than delimiter-driven:
 *
 *   - a scheme token is kept ONLY when the `=` sits within the first
 *     {@link MAX_SCHEME_TOKEN_LENGTH} characters, the prefix looks like an
 *     algorithm label, and at least {@link MIN_REDACTED_TAIL_LENGTH}
 *     characters follow it;
 *   - everything else is dropped entirely;
 *   - a short non-reversible {@link fingerprintSignature} is appended in both
 *     cases so deliveries remain correlatable.
 *
 * @example
 *   redactSignatureHeader('sha256=deadbeef1234')     // → 'sha256=…<8 hex>'
 *   redactSignatureHeader('hmac-sha512=abc12345')    // → 'hmac-sha512=…<8 hex>'
 *   redactSignatureHeader('xocA…LU26LyPQ=')          // → '…<8 hex>'  (Shopify)
 *   redactSignatureHeader('noequalssign')            // → '…<8 hex>'
 */
export function redactSignatureHeader(value: string): string {
  const fingerprint = fingerprintSignature(value);

  const eqIdx = value.indexOf('=');
  const hasSchemeToken = eqIdx > 0 && eqIdx <= MAX_SCHEME_TOKEN_LENGTH && value.length - (eqIdx + 1) >= MIN_REDACTED_TAIL_LENGTH && SCHEME_TOKEN_RE.test(value.slice(0, eqIdx));

  return hasSchemeToken ? `${value.slice(0, eqIdx)}=…${fingerprint}` : `…${fingerprint}`;
}
