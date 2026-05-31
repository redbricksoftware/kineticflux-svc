import * as crypto from 'node:crypto';

/**
 * Derives a 32-byte K_derived from an org token and organization ID using HKDF-SHA256.
 *
 * Salt: `kineticflux-org-kek-v1:<organizationId>` — binds the derived key to the specific org.
 * Info: `kf-org-kek` — context label for domain separation.
 *
 * Validation of orgToken length/entropy is the caller's responsibility (DTO layer).
 */
export function deriveKDerived(orgToken: string, organizationId: string): Buffer {
  const salt = Buffer.from('kineticflux-org-kek-v1:' + organizationId, 'utf8');
  const info = Buffer.from('kf-org-kek', 'utf8');
  const ikm = Buffer.from(orgToken, 'utf8');

  const derived = crypto.hkdfSync('sha256', ikm, salt, info, 32);
  return Buffer.from(derived);
}
