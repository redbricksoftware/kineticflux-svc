// svc/src/artifacts/guards/hmac-verifier.spec.ts
import { verifyInternalHmac, HmacVerifyResult } from './hmac-verifier.js';
import { createHash, createHmac } from 'node:crypto';

// v2 signer (mirrors runner hmacSigner.signInternalRequestV2):
// canonical := method\npath\ntimestamp\nnonce\nsha256hex(body)
function signV2(secret: string, method: string, path: string, ts: string, nonce: string, body: string): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret).update(`${method}\n${path}\n${ts}\n${nonce}\n${bodyHash}`).digest('hex');
}

describe('verifyInternalHmac (v2)', () => {
  const SECRET = 'test-hmac-secret';
  const NONCE = 'a'.repeat(32);
  const BODY = '{"secretRefIds":["x","y"]}';
  const now = () => String(Math.floor(Date.now() / 1000));

  it('returns VALID for a correct v2 signature within the window', () => {
    const ts = now();
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY, sig)).toBe(HmacVerifyResult.VALID);
  });

  it('returns VALID for a bodyless GET (empty-string body)', () => {
    const ts = now();
    const sig = signV2(SECRET, 'GET', '/internal/runs/r1/owner', ts, NONCE, '');
    expect(verifyInternalHmac(SECRET, 'GET', '/internal/runs/r1/owner', ts, NONCE, '', sig)).toBe(HmacVerifyResult.VALID);
  });

  it('returns INVALID when the body is tampered (replay against a different payload)', () => {
    const ts = now();
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    // attacker reuses ts+nonce+sig but swaps the body
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, '{"secretRefIds":["EVIL"]}', sig)).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID when the nonce is tampered', () => {
    const ts = now();
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, 'b'.repeat(32), BODY, sig)).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID when the nonce is missing (e.g. a legacy v1 request)', () => {
    const ts = now();
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, '', BODY, sig)).toBe(HmacVerifyResult.INVALID);
  });

  it('returns EXPIRED for a timestamp older than 30 seconds', () => {
    const ts = String(Math.floor(Date.now() / 1000) - 60);
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY, sig)).toBe(HmacVerifyResult.EXPIRED);
  });

  it('returns EXPIRED for a timestamp in the future by more than 5 seconds', () => {
    const ts = String(Math.floor(Date.now() / 1000) + 60);
    const sig = signV2(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY, sig)).toBe(HmacVerifyResult.EXPIRED);
  });

  it('returns INVALID for a wrong signature', () => {
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', now(), NONCE, BODY, 'deadbeef')).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID for a signature with wrong method', () => {
    const ts = now();
    const sig = signV2(SECRET, 'GET', '/internal/foo', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY, sig)).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID for a signature with wrong path', () => {
    const ts = now();
    const sig = signV2(SECRET, 'POST', '/internal/bar', ts, NONCE, BODY);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, NONCE, BODY, sig)).toBe(HmacVerifyResult.INVALID);
  });
});
