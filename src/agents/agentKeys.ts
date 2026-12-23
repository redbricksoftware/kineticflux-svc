import { createHash, createPublicKey, verify } from 'node:crypto';

/** Whether `signature` is one of `text` with this Ed25519 key. Both base64url. */
export function isSignedWith(publicKey: string, text: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** What people compare: the app shows this, and so does the CLI of the agent. Written as OpenSSH does it. */
export const keyFingerprint = (publicKey: string): string => `SHA256:${createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64').replace(/=+$/, '')}`;
