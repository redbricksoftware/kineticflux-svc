import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { isSignedWith, isUsableAgentKey } from './agentKeys.js';

const P = 2n ** 255n - 19n;
const littleEndian = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
const ORDER_8 = ['26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'].map((hex) => Buffer.from(hex, 'hex'));
const LOW_ORDER = [0n, 1n, P - 1n, P, P + 1n].map(littleEndian).concat(ORDER_8);
const withSign = (key: Buffer) => Buffer.concat([key.subarray(0, 31), Buffer.from([key[31] | 0x80])]);

describe('the key of an agent', () => {
  it.each(LOW_ORDER.flatMap((key) => [key, withSign(key)]).map((key) => key.toString('base64url')))('%s is refused: signatures for it can be made without a private key (svc-1016-02)', (key) => {
    // The neutral point and zero, which is a signature of about one text in eight, if not of all.
    const forged = Buffer.concat([littleEndian(1n), Buffer.alloc(32)]).toString('base64url');
    const texts = Array.from({ length: 200 }, (_, i) => `text ${i}`);
    const inOpenssl = (text: string) => {
      try {
        return verify(null, Buffer.from(text), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' }), Buffer.from(forged, 'base64url'));
      } catch {
        return false;
      }
    };
    // Written with the sign, the points without an x are no keys to some versions of OpenSSL.
    if (texts.some(inOpenssl)) forgeable.add(key);
    expect(texts.some((text) => isSignedWith(key, text, forged))).toBe(false);
    expect(isUsableAgentKey(key)).toBe(false);
  });
  const forgeable = new Set<string>();
  it('and OpenSSL alone lets such signatures pass', () => expect(forgeable.size).toBeGreaterThan(4));

  it('a real one is accepted', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const { x } = publicKey.export({ format: 'jwk' });
    expect(isUsableAgentKey(x!)).toBe(true);
    expect(isSignedWith(x!, 'text', sign(null, Buffer.from('text'), privateKey).toString('base64url'))).toBe(true);
  });
});
