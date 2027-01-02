import type pg from 'pg';
import type { MasterKey, WrappedDataKey } from '../builtin/masterKey.js';
import { readState } from '../services/secretStoreSession.js';

/**
 * Wraps every data key with another master key, in one transaction: afterwards all
 * are under the new one, or, when it was interrupted, all still under the old one.
 * No value is touched. Inside {@link whileNoSvcRuns}, because a running svc knows
 * only the old key. Returns how many there were, or null when it was done before.
 *
 * `from` is asked for only when it is needed: after an interruption the operator
 * may have put the new file in the place of the old one already.
 */
export async function rotateMasterKey(client: pg.Client, from: () => MasterKey, to: MasterKey): Promise<number | null> {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query<WrappedDataKey>(`SELECT "dataKeyId", "organizationId", "masterKeyId", "wrappedKey" FROM "secret_store_data_keys" FOR UPDATE`);
    const masterKeyId = (await readState(client))?.masterKeyId;
    if (!masterKeyId) throw new Error('The built-in store was never used, so there is nothing to change. Start svc with the new key.');
    if (masterKeyId === to.id) {
      await client.query('ROLLBACK');
      return null;
    }
    const current = from();
    if (masterKeyId !== current.id) throw new Error(`The present key has the id ${current.id}, but the secrets are under ${masterKeyId}. Nothing was changed.`);
    for (const wrapped of rows) {
      const dataKey = current.unwrap(wrapped);
      try {
        const again = to.wrap(dataKey, wrapped);
        const opened = to.unwrap(again);
        if (!opened.equals(dataKey)) throw new Error('A key did not read back. Nothing was changed.');
        opened.fill(0);
        await client.query(`UPDATE "secret_store_data_keys" SET "masterKeyId" = $2, "wrappedKey" = $3 WHERE "dataKeyId" = $1`, [again.dataKeyId, again.masterKeyId, again.wrappedKey]);
      } finally {
        dataKey.fill(0);
      }
    }
    await client.query(`UPDATE "secret_store" SET "masterKeyId" = $1`, [to.id]);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
