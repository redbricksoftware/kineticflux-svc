import { encryptSecret, decryptSecret } from './encrypt-secret.js';

describe('encrypt/decrypt round-trip', () => {
  const key = 'a'.repeat(64); // 32 bytes hex
  it('round-trips an arbitrary string', () => {
    const enc = encryptSecret('hello world', key);
    expect(enc).not.toBe('hello world');
    expect(decryptSecret(enc, key)).toBe('hello world');
  });
  it('different inputs produce different ciphertexts (random IV)', () => {
    expect(encryptSecret('x', key)).not.toBe(encryptSecret('x', key));
  });
});
