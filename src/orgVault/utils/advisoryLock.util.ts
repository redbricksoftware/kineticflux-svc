import * as crypto from 'node:crypto';
import type { EntityManager } from 'typeorm';

/*
 * THE ORDER OF LOCKS for all that writes organization vaults and secrets. Take
 * them in this order, leave out what is not needed, and never go back:
 *
 *  1. The rotation lock of the organization, `(organizationId, 'rotation')`, held
 *     by a session: one key change or migration at a time. It is lost with the
 *     session while the process goes on, so no secret may depend on it.
 *  2. The row in `organization_vaults`. FOR SHARE by whoever writes a secret,
 *     and before anything else in its transaction (svc-928-02); FOR UPDATE by
 *     whoever begins, ends or cancels a key change, or locks the vault.
 *  3. The value lock of a secret, {@link lockValues}, by whoever moves a secret
 *     to another path or encrypts its key again; several in the order of their
 *     keys. It is only against an earlier version of svc (svc-928-01, svc-930-01),
 *     which holds it from before it writes a value to Vault until it has stored
 *     the row. For two of the present version the row is enough.
 *  4. The lock of the reissues of the organization (`secret-ref-reissue:`), by
 *     SecretRefService.reissueActive only, which takes no value lock.
 *  5. The rows in `secret_refs`, and then `secret_value_purges`.
 *
 * Rows of flows, triggers and connections come after 2 and before 5. No Vault
 * call and no second database connection while 2 to 5 are held, except at the end
 * of a key change, for a limited time (OrgVaultService.finalizeKeyChange).
 *
 * The earlier version takes 1 (shared), 3, 5, and then 2 FOR SHARE, because the
 * triggers take it. That is another order, but not a deadlock: a lock FOR SHARE
 * passes those who wait FOR UPDATE, so it waits only for somebody who has 2 FOR
 * UPDATE, and that one never waits for 3 (it uses {@link tryLockValues}), nor for
 * a row of 5 whose value lock it does not have.
 */

/** Wait for the value locks of these secrets, and hold them until the transaction ends. */
export async function lockValues(em: Pick<EntityManager, 'query'>, secretRefIds: string[]): Promise<void> {
  await em.query('SELECT pg_advisory_xact_lock(k) FROM (SELECT k FROM unnest($1::bigint[]) k ORDER BY k) keys', [secretRefIds.map(valueLockKey)]);
}

/** The same, for whoever holds the vault row FOR UPDATE and must not wait. Returns the secrets whose value nobody else is changing. */
export async function tryLockValues(em: Pick<EntityManager, 'query'>, secretRefIds: string[]): Promise<Set<string>> {
  const rows: Array<{ id: string }> = await em.query('SELECT id FROM unnest($1::text[], $2::bigint[]) AS s(id, k) WHERE pg_try_advisory_xact_lock(k)', [secretRefIds, secretRefIds.map(valueLockKey)]);
  return new Set(rows.map((r) => r.id));
}

/** The key that svc has used since before organization handovers. Do not change it while such a version can still run. */
const valueLockKey = (secretRefId: string): string => computeAdvisoryLockKey(secretRefId, 'secretref-update');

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
