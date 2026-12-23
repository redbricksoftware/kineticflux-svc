import * as crypto from 'node:crypto';

/**
 * Derives a 32-byte K_derived from an org token and organization ID using HKDF-SHA256.
 *
 * Salt: `kineticflux-org-kek-v1:<organizationId>` — binds the derived key to the specific org.
 * Info: `kf-org-kek` — context label for domain separation.
 *
 * One pass of HKDF-SHA256 has no work factor: whoever has the stored canary can try
 * guesses offline at the speed of the hardware. That is safe because svc generates every
 * token from 32 random bytes and nobody can choose one (D80, svc-078-03). A token that a
 * customer chose before that stays in use until the next change of the key.
 */
export function deriveKDerived(orgToken: string, organizationId: string): Buffer {
  const salt = Buffer.from('kineticflux-org-kek-v1:' + organizationId, 'utf8');
  const info = Buffer.from('kf-org-kek', 'utf8');
  const ikm = Buffer.from(orgToken, 'utf8');

  const derived = crypto.hkdfSync('sha256', ikm, salt, info, 32);
  return Buffer.from(derived);
}
