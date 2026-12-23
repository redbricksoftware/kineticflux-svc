import { createHash, createPublicKey, verify } from 'node:crypto';

/**
 * The keys that nobody holds the private half of: points of order 1, 2, 4 and 8, in each way of writing them, without
 * the sign. With one of them anybody makes signatures that fit. The list of libsodium (`ge25519_has_small_order`).
 */
const LOW_ORDER = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);

/** False for a key with which a signature would prove nothing (svc-1016-02). */
export function isUsableAgentKey(publicKey: string): boolean {
  const bytes = Buffer.from(publicKey, 'base64url');
  if (bytes.length !== 32) return false;
  bytes[31] &= 0x7f;
  return !LOW_ORDER.has(bytes.toString('hex'));
}

/** Whether `signature` is one of `text` with this Ed25519 key. Both base64url. */
export function isSignedWith(publicKey: string, text: string, signature: string): boolean {
  if (!isUsableAgentKey(publicKey)) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** What people compare: the app shows this, and so does the CLI of the agent. Written as OpenSSH does it. */
export const keyFingerprint = (publicKey: string): string => `SHA256:${createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64').replace(/=+$/, '')}`;
