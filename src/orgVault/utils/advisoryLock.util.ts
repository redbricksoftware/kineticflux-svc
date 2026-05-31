import * as crypto from 'node:crypto';

/**
 * Computes a stable 64-bit advisory lock key for Postgres pg_try_advisory_lock.
 * Uses SHA-256 of the concatenated orgId and scope string, truncated to 8 bytes
 * and interpreted as a signed bigint (Postgres advisory lock key is int8).
 *
 * Extracted from OrgVaultService so SecretRefService can also probe for
 * in-progress rotations without a circular module dependency.
 */
export function computeAdvisoryLockKey(orgId: string, scope: string): string {
  const hash = crypto.createHash('sha256').update(`${orgId}:${scope}`).digest();
  // Take first 8 bytes as a BigInt; interpret as signed int64.
  const unsigned = BigInt('0x' + hash.subarray(0, 8).toString('hex'));
  // Postgres advisory lock keys are signed int8 (range: -2^63..2^63-1).
  const max64 = BigInt('0x8000000000000000');
  const signed = unsigned >= max64 ? unsigned - BigInt('0x10000000000000000') : unsigned;
  return signed.toString();
}
