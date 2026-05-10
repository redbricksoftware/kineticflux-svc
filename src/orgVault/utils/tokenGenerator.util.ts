import * as crypto from 'crypto';
// bs58 is an ESM package; require its .default for CJS interop
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bs58Module = require('bs58');
const bs58Encoder = bs58Module.default ?? bs58Module;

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
