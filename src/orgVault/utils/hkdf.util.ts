import * as crypto from 'node:crypto';

/**
 * Derives a 32-byte K_derived from an org token and organization ID using HKDF-SHA256.
 *
 * Salt: `kineticflux-org-kek-v1:<organizationId>` — binds the derived key to the specific org.
 * Info: `kf-org-kek` — context label for domain separation.
 *
 * Validation of orgToken length/entropy is the caller's responsibility (DTO layer).
 *
 * --- SECURITY NOTE (svc-22-F2 — accepted tracked follow-up) ---
 * The derivation is a single-pass HKDF-SHA256 with no offline work factor (no
 * argon2id / scrypt / bcrypt). This means an adversary who exfiltrates stored
 * ciphertext can attempt offline dictionary attacks at hardware SHA-256 speeds.
 *
 * ACCEPTED RISK: the orgToken is a high-entropy platform-generated secret
 * (≥ 32 random bytes / 64-char hex, enforced by assertOrgTokenEntropy). At
 * that entropy level a dictionary attack is computationally infeasible, making
 * a memory-hard KDF academically desirable but practically unnecessary for
 * launch.
 *
 * MIGRATION PLAN (pre-GA, coordinated deploy):
 *   1. Introduce argon2id pepper before HKDF:
 *      K_stretched = argon2id(password=orgToken, salt=orgId, m=64MB, t=3)
 *      K_derived   = HKDF-SHA256(ikm=K_stretched, salt=..., info=...)
 *   2. Detect user-supplied vs platform-generated tokens at derive time
 *      (platform tokens already have ≥256 bits; user-supplied ones may be weaker).
 *   3. Build a one-time migration: on next vault.unlock() re-derive with the
 *      new path and re-wrap every PHASE2 secret; mark the vault row
 *      `kdf_version = 2`. v1 rows remain readable during the transition window.
 *   4. Requires a maintenance window + coordinated svc deploy.
 *
 * Tracked: security follow-up svc-22-F2 in todo_and_plans/2026-05-29-launch-gating-index.md
 */
export function deriveKDerived(orgToken: string, organizationId: string): Buffer {
  const salt = Buffer.from('kineticflux-org-kek-v1:' + organizationId, 'utf8');
  const info = Buffer.from('kf-org-kek', 'utf8');
  const ikm = Buffer.from(orgToken, 'utf8');

  const derived = crypto.hkdfSync('sha256', ikm, salt, info, 32);
  return Buffer.from(derived);
}
