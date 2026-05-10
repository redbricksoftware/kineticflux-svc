import * as crypto from 'crypto';
import {
  aesGcmEncrypt,
  aesGcmDecrypt,
  packAesGcm,
  unpackAesGcm,
} from './aesGcm.util';

const makeKey = () => crypto.randomBytes(32);

describe('aesGcmEncrypt / aesGcmDecrypt', () => {
  it('round-trips plaintext with a K_derived-shaped key (32 bytes)', () => {
    const key = makeKey();
    const plaintext = Buffer.from('hello world secret');
    const ct = aesGcmEncrypt(plaintext, key);
    const decrypted = aesGcmDecrypt(ct, key);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it('round-trips plaintext with a DEK-shaped key (32 bytes)', () => {
    const key = makeKey();
    const plaintext = Buffer.from('another secret value');
    const ct = aesGcmEncrypt(plaintext, key);
    const decrypted = aesGcmDecrypt(ct, key);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it('produces a fresh nonce each call (same plaintext + key yields different ciphertext)', () => {
    const key = makeKey();
    const plaintext = Buffer.from('determinism check');
    const ct1 = aesGcmEncrypt(plaintext, key);
    const ct2 = aesGcmEncrypt(plaintext, key);
    expect(ct1.nonce.equals(ct2.nonce)).toBe(false);
    expect(ct1.ciphertext.equals(ct2.ciphertext)).toBe(false);
  });

  it('nonce is 12 bytes', () => {
    const key = makeKey();
    const ct = aesGcmEncrypt(Buffer.from('test'), key);
    expect(ct.nonce.length).toBe(12);
  });

  it('tag is 16 bytes', () => {
    const key = makeKey();
    const ct = aesGcmEncrypt(Buffer.from('test'), key);
    expect(ct.tag.length).toBe(16);
  });

  it('decrypt with wrong key throws', () => {
    const key1 = makeKey();
    const key2 = makeKey();
    const plaintext = Buffer.from('secret data');
    const ct = aesGcmEncrypt(plaintext, key1);
    expect(() => aesGcmDecrypt(ct, key2)).toThrow();
  });

  it('tampered ciphertext throws', () => {
    const key = makeKey();
    const ct = aesGcmEncrypt(Buffer.from('tamper me'), key);
    const tampered = {
      ...ct,
      ciphertext: Buffer.from(ct.ciphertext.map((b, i) => (i === 0 ? b ^ 0xff : b))),
    };
    expect(() => aesGcmDecrypt(tampered, key)).toThrow();
  });

  it('tampered tag throws', () => {
    const key = makeKey();
    const ct = aesGcmEncrypt(Buffer.from('tamper tag'), key);
    const tampered = {
      ...ct,
      tag: Buffer.from(ct.tag.map((b, i) => (i === 0 ? b ^ 0xff : b))),
    };
    expect(() => aesGcmDecrypt(tampered, key)).toThrow();
  });
});

describe('packAesGcm / unpackAesGcm', () => {
  it('round-trips through pack/unpack', () => {
    const key = makeKey();
    const plaintext = Buffer.from('pack round trip');
    const ct = aesGcmEncrypt(plaintext, key);
    const packed = packAesGcm(ct);
    expect(typeof packed).toBe('string');

    const unpacked = unpackAesGcm(packed);
    expect(unpacked.nonce.equals(ct.nonce)).toBe(true);
    expect(unpacked.ciphertext.equals(ct.ciphertext)).toBe(true);
    expect(unpacked.tag.equals(ct.tag)).toBe(true);
  });

  it('unpacked ciphertext decrypts correctly', () => {
    const key = makeKey();
    const plaintext = Buffer.from('full e2e');
    const ct = aesGcmEncrypt(plaintext, key);
    const packed = packAesGcm(ct);
    const unpacked = unpackAesGcm(packed);
    const decrypted = aesGcmDecrypt(unpacked, key);
    expect(decrypted.equals(plaintext)).toBe(true);
  });
});
