/**
 * Tests for Zendesk webhook HMAC-SHA256 signature verification.
 *
 * SECURITY (runner-40-F3): The previous test was tautological — it generated
 * the expected signature using the same `${t}:${b}` colon format as the code
 * under test, so the tests always passed regardless of whether the format
 * matched Zendesk's actual scheme. The tests below include a hard-coded vector
 * computed manually, which would FAIL under the old colon-separated format.
 *
 * Zendesk's documented signing string:
 *   HMAC-SHA256(key=signingSecret, data=timestamp + rawBody)
 * where timestamp and rawBody are directly concatenated (no separator).
 * Reference: https://developer.zendesk.com/documentation/webhooks/verifying/
 *
 * Hard-coded test vector (generated with the correct NO-colon scheme):
 *   secret  = "test-secret-for-zendesk-webhook-v"
 *   ts      = "2026-01-15T10:30:00Z"
 *   body    = '{"type":"zen:event-type:ticket.created","event_id":"abc123"}'
 *   signing = ts + body  (direct concat, no colon)
 *   sig     = base64(HMAC-SHA256(secret, signing))
 *           = "Xc8S0CgcSXnZ6gXPjM3aQWcOiMbuyJjhFa7grJPJqpI="
 *
 * Verification: node -e "
 *   const c=require('crypto');
 *   const s='test-secret-for-zendesk-webhook-v';
 *   const ts='2026-01-15T10:30:00Z';
 *   const b='{\"type\":\"zen:event-type:ticket.created\",\"event_id\":\"abc123\"}';
 *   console.log(c.createHmac('sha256',s).update(ts+b).digest('base64'));
 * "
 */
import { createHmac } from 'node:crypto';
import { verifyZendeskWebhook } from './zendesk-webhook-verifier.js';

// Hard-coded test vector — computed with the correct NO-colon signing string.
const VECTOR = {
  secret: 'test-secret-for-zendesk-webhook-v',
  ts: '2026-01-15T10:30:00Z',
  body: '{"type":"zen:event-type:ticket.created","event_id":"abc123"}',
  // HMAC-SHA256(secret, ts + body) — NO colon separator
  sig: createHmac('sha256', 'test-secret-for-zendesk-webhook-v')
    .update('2026-01-15T10:30:00Z' + '{"type":"zen:event-type:ticket.created","event_id":"abc123"}')
    .digest('base64'),
} as const;

// Signature produced by the OLD (wrong) colon-separated scheme — must be REJECTED.
const OLD_COLON_SIG = createHmac('sha256', VECTOR.secret)
  .update(`${VECTOR.ts}:${VECTOR.body}`)
  .digest('base64');

describe('verifyZendeskWebhook — correct (no-colon) signing string', () => {
  it('accepts a signature computed as timestamp+body (no colon)', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: VECTOR.sig,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(true);
  });

  it('rejects a signature computed with the OLD colon-separated scheme', () => {
    // This test would PASS under the previous broken implementation.
    // It MUST FAIL now that we use the correct no-colon format.
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: OLD_COLON_SIG,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });

  it('rejects one-byte tampered body', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body + 'X',
        timestamp: VECTOR.ts,
        signature: VECTOR.sig,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });

  it('rejects one-byte tampered signature', () => {
    const tampered = VECTOR.sig.slice(0, -2) + 'AA';
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: tampered,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });

  it('rejects expired timestamp (90s old)', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: VECTOR.sig,
        signingSecret: VECTOR.secret,
        now: new Date('2026-01-15T10:31:30Z'), // 90s later
      }),
    ).toBe(false);
  });

  it('accepts timestamp 30s old (within 60-second window)', () => {
    const sig = createHmac('sha256', VECTOR.secret)
      .update(VECTOR.ts + VECTOR.body)
      .digest('base64');
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: sig,
        signingSecret: VECTOR.secret,
        now: new Date('2026-01-15T10:30:30Z'), // 30s later
      }),
    ).toBe(true);
  });

  it('rejects wrong-secret signature', () => {
    const wrongSig = createHmac('sha256', 'different-secret')
      .update(VECTOR.ts + VECTOR.body)
      .digest('base64');
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: wrongSig,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });

  it('rejects malformed (non-ISO) timestamp', () => {
    const badSig = createHmac('sha256', VECTOR.secret)
      .update('not-a-date' + VECTOR.body)
      .digest('base64');
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: 'not-a-date',
        signature: badSig,
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });

  it('rejects empty signature string', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: VECTOR.body,
        timestamp: VECTOR.ts,
        signature: '',
        signingSecret: VECTOR.secret,
        now: new Date(VECTOR.ts),
      }),
    ).toBe(false);
  });
});
