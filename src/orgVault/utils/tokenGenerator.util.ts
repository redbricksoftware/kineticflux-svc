import * as crypto from 'crypto';
// bs58 is an ESM package; its default export is the base58 encoder/decoder.
import bs58Encoder from 'bs58';

/**
 * Generates a platform-issued org token (T_org).
 * Uses 32 cryptographically random bytes encoded as base58 (~44 chars).
 * Base58 avoids ambiguous characters (0, O, I, l) making tokens safe
 * for copy-paste and URL embedding.
 */
export function generatePlatformOrgToken(): string {
  const randomBytes = crypto.randomBytes(32);
  return bs58Encoder.encode(randomBytes) as string;
}
