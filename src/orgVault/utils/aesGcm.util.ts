import * as crypto from 'node:crypto';

export interface AesGcmCiphertext {
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

/**
 * Encrypts plaintext with AES-256-GCM using a 32-byte key.
 * A fresh 12-byte nonce is generated for each call.
 */
export function aesGcmEncrypt(plaintext: Buffer, key: Buffer): AesGcmCiphertext {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { nonce, ciphertext: encrypted, tag };
}

/**
 * Decrypts an AES-256-GCM ciphertext. Throws on auth-tag mismatch.
 */
export function aesGcmDecrypt(ct: AesGcmCiphertext, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, ct.nonce);
  decipher.setAuthTag(ct.tag);
  return Buffer.concat([decipher.update(ct.ciphertext), decipher.final()]);
}

/**
 * Wire format: base64( nonce[12] || ciphertext[variable] || tag[16] )
 */
export function packAesGcm(ct: AesGcmCiphertext): string {
  return Buffer.concat([ct.nonce, ct.ciphertext, ct.tag]).toString('base64');
}

/**
 * Parses the wire format produced by `packAesGcm`.
 */
export function unpackAesGcm(b64: string): AesGcmCiphertext {
  const buf = Buffer.from(b64, 'base64');
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);
  return { nonce, ciphertext, tag };
}
