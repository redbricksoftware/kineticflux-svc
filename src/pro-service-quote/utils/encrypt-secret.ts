import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;

/**
 * Parse + validate the AES-256-GCM key. Exported so boot-time checks
 * (ProServiceQuoteService.onApplicationBootstrap, proservicequ-1-6) can assert
 * key VALIDITY with the exact same rule encrypt/decrypt apply at runtime,
 * instead of only asserting the env var is non-empty.
 */
export function readKey(hexKey: string): Buffer {
  const buf = Buffer.from(hexKey, 'hex');
  if (buf.length !== 32) throw new Error('encryption_key_must_be_32_bytes_hex');
  return buf;
}

export function encryptSecret(plaintext: string, hexKey: string): string {
  const key = readKey(hexKey);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join('.');
}

export function decryptSecret(blob: string, hexKey: string): string {
  const key = readKey(hexKey);
  const [ivB64, tagB64, encB64] = blob.split('.');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const enc = Buffer.from(encB64, 'base64');
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
