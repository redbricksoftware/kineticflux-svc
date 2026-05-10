import * as crypto from 'crypto';
import { aesGcmEncrypt, aesGcmDecrypt, packAesGcm, unpackAesGcm } from './aesGcm.util';

/**
 * Encrypts `plaintext` under `kDerived` and returns a base64 wire-format string.
 * Used to build a canary value stored alongside wrapped DEKs so that the
 * correct K_derived can be verified without touching Vault.
 */
export function buildCanary(kDerived: Buffer, plaintext: string): string {
  const ct = aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), kDerived);
  return packAesGcm(ct);
}

/**
 * Verifies that `ciphertextB64` decrypts to `expectedPlaintext` under `kDerived`.
 * Returns false on any crypto error or mismatch — never throws.
 * The comparison uses `crypto.timingSafeEqual` to prevent timing oracle attacks.
 */
export function verifyCanary(
  ciphertextB64: string,
  expectedPlaintext: string,
  kDerived: Buffer,
): boolean {
  let decrypted: Buffer;
  try {
    const ct = unpackAesGcm(ciphertextB64);
    decrypted = aesGcmDecrypt(ct, kDerived);
  } catch {
    return false;
  }

  const expected = Buffer.from(expectedPlaintext, 'utf8');

  // Length mismatch means tampered or wrong key — short-circuit is acceptable per spec §4.5
  // (timing concern is on the byte comparison, not the length check).
  if (decrypted.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(decrypted, expected);
}
