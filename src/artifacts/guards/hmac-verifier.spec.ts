// svc/src/artifacts/guards/hmac-verifier.spec.ts
import { verifyInternalHmac, HmacVerifyResult } from './hmac-verifier.js';
import { createHmac } from 'node:crypto';

function sign(secret: string, method: string, path: string, ts: string): string {
  return createHmac('sha256', secret).update(`${method}\n${path}\n${ts}`).digest('hex');
}

describe('verifyInternalHmac', () => {
  const SECRET = 'test-hmac-secret';

  it('returns VALID for a correct signature within the window', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(SECRET, 'POST', '/internal/foo', ts);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, sig)).toBe(HmacVerifyResult.VALID);
  });

  it('returns EXPIRED for a timestamp older than 30 seconds', () => {
    const ts = String(Math.floor(Date.now() / 1000) - 60);
    const sig = sign(SECRET, 'POST', '/internal/foo', ts);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, sig)).toBe(HmacVerifyResult.EXPIRED);
  });

  it('returns EXPIRED for a timestamp in the future by more than 5 seconds', () => {
    const ts = String(Math.floor(Date.now() / 1000) + 60);
    const sig = sign(SECRET, 'POST', '/internal/foo', ts);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, sig)).toBe(HmacVerifyResult.EXPIRED);
  });

  it('returns INVALID for a wrong signature', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, 'deadbeef')).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID for a signature with wrong method', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(SECRET, 'GET', '/internal/foo', ts);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, sig)).toBe(HmacVerifyResult.INVALID);
  });

  it('returns INVALID for a signature with wrong path', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(SECRET, 'POST', '/internal/bar', ts);
    expect(verifyInternalHmac(SECRET, 'POST', '/internal/foo', ts, sig)).toBe(HmacVerifyResult.INVALID);
  });
});
