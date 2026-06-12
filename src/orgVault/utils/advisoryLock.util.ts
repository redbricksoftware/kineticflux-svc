import * as crypto from 'node:crypto';

/**
 * Computes a stable 64-bit advisory lock key for Postgres pg_try_advisory_lock.
 * Uses SHA-256 of the concatenated orgId and scope string, truncated to 8 bytes
 * and interpreted as a signed bigint (Postgres advisory lock key is int8).
 *
 * Extracted from OrgVaultService so SecretRefService can also probe for
 * in-progress rotations without a circular module dependency.
 *
 * COLLISION BOUND (svc-22-F4): the 64-bit key space means two distinct
 * (orgId, scope) pairs collide with birthday probability ~50% at ~2^32 (≈4 billion)
 * distinct orgs.  At current and near-future scale (thousands of orgs) the
 * collision probability is negligible (< 1 in 10^9 per pair).  The consequence
 * of a collision is an availability issue (a vault rotation for org A temporarily
 * blocks org B's rotation with a spurious ROTATION_IN_PROGRESS 409), NOT an
 * isolation breach — the lock does not grant access to org data.
 *
 * If the platform reaches millions of orgs: switch to the two-argument form
 * `pg_try_advisory_lock(classid, objid)` (two int4 values) keyed on separate
 * halves of the hash, giving effectively collision-free behaviour across 2^32
 * orgs per scope.  At the current scale this change is unnecessary.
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
