import { buildCanary, verifyCanary } from './canary.util.js';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const crypto = require('crypto') as typeof import('crypto');

const makeKDerived = () => crypto.randomBytes(32);

describe('buildCanary / verifyCanary', () => {
  it('build then verify with the same K_derived → true', () => {
    const kDerived = makeKDerived();
    const plaintext = 'canary-value-abc123';
    const b64 = buildCanary(kDerived, plaintext);
    expect(verifyCanary(b64, plaintext, kDerived)).toBe(true);
  });

  it('verify with a different K_derived → false (auth tag fails)', () => {
    const kDerived1 = makeKDerived();
    const kDerived2 = makeKDerived();
    const plaintext = 'canary-value-abc123';
    const b64 = buildCanary(kDerived1, plaintext);
    expect(verifyCanary(b64, plaintext, kDerived2)).toBe(false);
  });

  it('verify with the right K_derived but tampered ciphertext → false', () => {
    const kDerived = makeKDerived();
    const plaintext = 'canary-value';
    const b64 = buildCanary(kDerived, plaintext);
    // Flip a byte in the middle of the packed buffer
    const buf = Buffer.from(b64, 'base64');
    buf[15] ^= 0xff;
    const tampered = buf.toString('base64');
    expect(verifyCanary(tampered, plaintext, kDerived)).toBe(false);
  });

  it('uses crypto.timingSafeEqual for the comparison', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    const kDerived = makeKDerived();
    const plaintext = 'timing-safe-check';
    const b64 = buildCanary(kDerived, plaintext);
    verifyCanary(b64, plaintext, kDerived);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('buildCanary returns a non-empty base64 string', () => {
    const kDerived = makeKDerived();
    const b64 = buildCanary(kDerived, 'some-plaintext');
    expect(typeof b64).toBe('string');
    expect(b64.length).toBeGreaterThan(0);
  });
});
