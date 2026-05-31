// ESM note: canary.util.ts does `import * as crypto from 'crypto'` and the
// "uses timingSafeEqual" test needs to observe that call. Native-ESM builtin
// namespaces are sealed, so jest.spyOn(crypto, ...) throws. Instead we mock the
// 'crypto' module (jest.unstable_mockModule) spreading the real module and
// wrapping timingSafeEqual in a call-through jest.fn, then dynamic-import the
// SUT after the mock is registered. The `jest` global comes from the shim.
import { jest as jestEsm } from '@jest/globals';

const timingSafeEqualMock = jest.fn();
jestEsm.unstable_mockModule('crypto', () => {
  const actual = jestEsm.requireActual<typeof import('crypto')>('crypto');
  timingSafeEqualMock.mockImplementation((a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => actual.timingSafeEqual(a, b));
  return { ...actual, default: actual, timingSafeEqual: timingSafeEqualMock };
});

const { buildCanary, verifyCanary } = await import('./canary.util.js');
const crypto = await import('node:crypto');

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
    const kDerived = makeKDerived();
    const plaintext = 'timing-safe-check';
    const b64 = buildCanary(kDerived, plaintext);
    timingSafeEqualMock.mockClear();
    verifyCanary(b64, plaintext, kDerived);
    expect(timingSafeEqualMock).toHaveBeenCalled();
  });

  it('buildCanary returns a non-empty base64 string', () => {
    const kDerived = makeKDerived();
    const b64 = buildCanary(kDerived, 'some-plaintext');
    expect(typeof b64).toBe('string');
    expect(b64.length).toBeGreaterThan(0);
  });
});
