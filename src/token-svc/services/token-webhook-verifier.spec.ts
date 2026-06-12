import { createHmac } from 'node:crypto';
import { verifyWebhookSignature } from './token-webhook-verifier.js';

const SECRET = 'abc123secrethex';
const BODY = '{"orgId":"org-1","thresholdKind":"warning"}';

function sign(secret: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

describe('verifyWebhookSignature', () => {
  it('returns true for a valid signature', () => {
    const header = sign(SECRET, BODY);
    expect(verifyWebhookSignature(SECRET, BODY, header)).toBe(true);
  });

  it('returns false when the body has been tampered', () => {
    const header = sign(SECRET, BODY);
    expect(verifyWebhookSignature(SECRET, BODY + 'x', header)).toBe(false);
  });

  it('returns false when the secret is wrong', () => {
    const header = sign('wrongsecret', BODY);
    expect(verifyWebhookSignature(SECRET, BODY, header)).toBe(false);
  });

  it('returns false when the header has the wrong prefix', () => {
    const hex = createHmac('sha256', SECRET).update(BODY).digest('hex');
    expect(verifyWebhookSignature(SECRET, BODY, `md5=${hex}`)).toBe(false);
  });

  it('returns false for an empty header', () => {
    expect(verifyWebhookSignature(SECRET, BODY, '')).toBe(false);
  });

  // svc-34-F2: fail-closed on empty/falsy HMAC secret — an empty key would
  // compute a deterministic HMAC an attacker can predict.
  it('returns false when the secret is empty (fail-closed)', () => {
    // Compute what the HMAC would be under an empty key so we can prove the
    // function rejects it even when the header matches.
    const signedWithEmpty = sign('', BODY);
    expect(verifyWebhookSignature('', BODY, signedWithEmpty)).toBe(false);
  });
});
