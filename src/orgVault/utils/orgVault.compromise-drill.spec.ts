/**
 * OrgVault compromise drill (Task 13.2).
 *
 * Proves K_derived is the cryptographic gate: even if an attacker holds
 * both the raw DB `wrappedDek` value AND can call Vault Transit decrypt
 * (i.e., they have the AppRole token), they still cannot recover the
 * secret plaintext without the correct K_derived derived from T_org.
 *
 * The drill:
 *  1. Build a realistic PHASE2 chain-encrypted blob as the service does.
 *  2. Simulate what an attacker can do: transit-decrypt wrappedDek → innerBlob.
 *  3. Try multiple random K_derived guesses to decrypt the innerBlob.
 *  4. Assert ALL attempts throw an AES-GCM auth-tag mismatch error.
 *
 * This is a pure crypto unit test — no DB, no HTTP. It exercises
 * aesGcm.util.ts and hkdf.util.ts directly.
 */

import * as crypto from 'node:crypto';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from './aesGcm.util.js';
import { deriveKDerived } from './hkdf.util.js';

// ---------------------------------------------------------------------------
// Helpers mirroring OrgVaultService Phase-2 chain-encrypt
// ---------------------------------------------------------------------------

/** Build the inner blob as SecretRefService does. */
function buildInnerBlob(plaintext: string, kDerived: Buffer): string {
  const dek = crypto.randomBytes(32);
  const ciphertext = aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek);
  // Pack dek + ciphertext into wire format: base64(dek_hex + ':' + aesGcmPacked)
  const dekHex = dek.toString('hex');
  const ctPacked = packAesGcm(ciphertext);
  const combined = Buffer.from(`${dekHex}:${ctPacked}`, 'utf8');
  // Inner-encrypt combined under K_derived
  const innerCt = aesGcmEncrypt(combined, kDerived);
  return packAesGcm(innerCt);
}

/** Attempt to decrypt the inner blob with a candidate K_derived. Throws on mismatch. */
function attemptDecryptInnerBlob(innerBlobB64: string, candidateKey: Buffer): Buffer {
  const ct = unpackAesGcm(innerBlobB64);
  return aesGcmDecrypt(ct, candidateKey);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('OrgVault compromise drill — K_derived is the cryptographic gate', () => {
  const orgId = '00000000-0000-0000-0000-000000000001';
  const correctToken = 'correct-org-token-with-sufficient-entropy-for-the-vault-spec';
  const plaintext = 'super-secret-api-key-value';

  let kDerivedCorrect: Buffer;
  let innerBlobB64: string;

  beforeAll(() => {
    kDerivedCorrect = deriveKDerived(correctToken, orgId);
    innerBlobB64 = buildInnerBlob(plaintext, kDerivedCorrect);
  });

  it('correct K_derived decrypts the inner blob successfully', () => {
    const decrypted = attemptDecryptInnerBlob(innerBlobB64, kDerivedCorrect);
    // The decrypted value is the dek+ciphertext blob; it should be non-empty
    expect(decrypted.length).toBeGreaterThan(0);
    // Verify it is parseable (dek:ciphertext format)
    const parts = decrypted.toString('utf8').split(':');
    expect(parts.length).toBeGreaterThanOrEqual(2);
  });

  it('wrong K_derived from a different org throws AES-GCM auth-tag error', () => {
    const wrongOrgId = '00000000-0000-0000-0000-000000000002';
    const kWrong = deriveKDerived(correctToken, wrongOrgId);
    expect(() => attemptDecryptInnerBlob(innerBlobB64, kWrong)).toThrow();
  });

  it('wrong K_derived from a different token throws AES-GCM auth-tag error', () => {
    const wrongToken = 'wrong-org-token-with-sufficient-entropy-for-the-vault-spec!';
    const kWrong = deriveKDerived(wrongToken, orgId);
    expect(() => attemptDecryptInnerBlob(innerBlobB64, kWrong)).toThrow();
  });

  it('attacker with raw Vault Transit access cannot brute-force K_derived — 50 random guesses all fail', () => {
    // Simulate: attacker has the innerBlob (from DB + Transit decrypt).
    // Without K_derived, they must guess the 32-byte HKDF output.
    // Even 50 random 32-byte guesses fail with auth-tag mismatch.
    const attempts = 50;
    let failures = 0;

    for (let i = 0; i < attempts; i++) {
      const randomGuess = crypto.randomBytes(32);
      try {
        attemptDecryptInnerBlob(innerBlobB64, randomGuess);
        // If we somehow reach here, the guess was accidentally correct
        // (probability 1/2^256 — effectively impossible)
      } catch {
        failures++;
      }
    }

    expect(failures).toBe(attempts);
  });

  it('attacker with K_derived from wrong salt (no org binding) cannot decrypt', () => {
    // HKDF uses orgId as salt; attacker who derives HKDF without the org-binding
    // gets a different 32 bytes.
    const kNoSalt = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(correctToken), Buffer.alloc(0), Buffer.from('kf-org-kek'), 32));
    expect(() => attemptDecryptInnerBlob(innerBlobB64, kNoSalt)).toThrow();
  });

  it('truncated K_derived (31 bytes, wrong length) throws', () => {
    const truncated = kDerivedCorrect.subarray(0, 31);
    // AES-256-GCM requires exactly 32-byte key; Node throws on wrong key length
    expect(() => attemptDecryptInnerBlob(innerBlobB64, truncated)).toThrow();
  });

  it('all-zero K_derived (attacker guess) fails with auth-tag mismatch', () => {
    const zeros = Buffer.alloc(32, 0);
    expect(() => attemptDecryptInnerBlob(innerBlobB64, zeros)).toThrow();
  });

  it('all-FF K_derived (attacker guess) fails with auth-tag mismatch', () => {
    const allFF = Buffer.alloc(32, 0xff);
    expect(() => attemptDecryptInnerBlob(innerBlobB64, allFF)).toThrow();
  });

  it('different plaintext produces a different innerBlob (encryption is not deterministic)', () => {
    const blob1 = buildInnerBlob('secret-a', kDerivedCorrect);
    const blob2 = buildInnerBlob('secret-a', kDerivedCorrect);
    // Nonces are random → blobs differ even for identical plaintext
    expect(blob1).not.toBe(blob2);
  });
});
