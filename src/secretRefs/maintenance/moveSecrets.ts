import { NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { decryptToken } from '../../orgVault/utils/envelope.util.js';
import { UnreadableValueError } from '../builtin/builtinSecretStore.js';
import type { SecretStoreKind } from '../secretStore.config.js';
import { type AccessContext, type SecretStore, VaultOperationError } from '../services/secretStore.js';
import { emptyBuiltinStore, readState } from '../services/secretStoreSession.js';

/** How many are worked on at the same time. */
const BATCH = 20;
const ACTOR = 'secret-store-command';
const CONTEXT: AccessContext = { organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: ACTOR, source: SecretAccessSourceENUM.SVC };
/** One row in the audit log for the whole move, written with it, instead of one for each access. */
const notRecorded = () => undefined;

export interface Move {
  /** From {@link whileNoSvcRuns}. */
  client: pg.Client;
  from: { kind: SecretStoreKind; store: SecretStore };
  to: { kind: SecretStoreKind; store: SecretStore };
  /** Of the built-in store, whichever of the two it is. */
  masterKeyId: string;
  /** Go on although some secrets cannot be read where they are. They are as lost afterwards as they were before. */
  leaveUnreadable?: boolean;
  say?: (text: string) => void;
}

interface StoredSecret {
  path: string;
  what: string;
}

/**
 * What in the database is encrypted with a key of the store: where it is, and with
 * which key. `id` and `sealed` are columns of `table`.
 */
interface SealedColumn {
  table: string;
  id: string;
  sealed: string;
  /** The name of the key, in the row itself or in `organization_vaults`, which is `v`. */
  key: string;
}
const SEALED_COLUMNS: SealedColumn[] = [
  { table: 'secret_refs', id: 'secretRefId', sealed: 'wrappedDek', key: 'v."transitKeyName"' },
  { table: 'organization_vaults', id: 'organizationId', sealed: 'sealedKDerived', key: 't."sealTransitKeyName"' },
  { table: 'organization_vault_run_grants', id: 'organizationId', sealed: 'sealedKDerived', key: 't."sealTransitKeyName"' },
  { table: 'organization_vault_handovers', id: 'organizationId', sealed: 'sealedToken', key: 'v."transitKeyName"' },
  { table: 'organization_vault_handovers', id: 'organizationId', sealed: 'sealedFromKey', key: 'v."transitKeyName"' },
];

interface Sealed {
  id: string;
  organizationId: string;
  key: string;
  sealed: string;
}

/**
 * Moves every secret to the other store. Two kinds of things: the values, which
 * are copied to the same paths, and what the database keeps encrypted with the keys
 * of a store. Those keys cannot be copied, so the other store gets its own, and
 * that layer is opened and made again. The layer under it, of an organization with
 * its own vault, stays closed: nobody needs its token for this.
 *
 * Until the end, only the store that is not in use is written to, and each copy is
 * read back. Then one transaction changes the database over. So it can be stopped
 * at any point and repeated. Nothing is deleted in the old store: that is
 * {@link deleteOld}, when svc was seen to work.
 *
 * Returns how many values were moved.
 */
export async function moveSecrets({ client, from, to, masterKeyId, leaveUnreadable = false, say = () => undefined }: Move): Promise<number> {
  const state = await readState(client);
  if (state && state.store !== from.kind) throw new Error(`The secrets are in the store "${state.store}" already.`);
  const [{ migrating }] = await rows<{ migrating: number }>(client, `SELECT count(*)::int AS "migrating" FROM "secret_refs" WHERE "migrationState" = 'MIGRATING'`);
  if (migrating > 0) throw new Error(`${migrating} secret(s) are in the middle of a migration to an organization vault. Start svc with the present store, wait some minutes until it has sorted them out, and repeat this.`);

  await prepareBuiltin(client, from.kind, masterKeyId);
  const secrets = await secretsInUse(client);
  await removeAbandoned(client, to, new Set(secrets.map(({ path }) => path)));
  await client.query(`INSERT INTO "secret_store_leftovers" ("store", "path") SELECT $1, p FROM unnest($2::text[]) p ON CONFLICT DO NOTHING`, [to.kind, secrets.map(({ path }) => path)]);

  const unreadable: string[] = [];
  const orUnreadable = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      if (!isUnreadable(err)) throw err;
      unreadable.push(what);
    }
  };

  say(`Copying ${secrets.length} value(s).`);
  await inBatches(secrets, async (batch) => void (await Promise.all(batch.map(({ path, what }) => orUnreadable(what, () => copyValue(from.store, to.store, path))))));

  await copyKeys(client, from.store, to.store, orUnreadable);
  const resealed: Array<{ column: SealedColumn; rows: Sealed[] }> = [];
  for (const column of SEALED_COLUMNS) {
    const done: Sealed[] = [];
    await inBatches(await sealedRows(client, column), async (batch) => {
      await Promise.all(batch.map((row) => orUnreadable(`${column.table} ${row.id}`, async () => void done.push({ ...row, sealed: await sealAgain(from.store, to.store, row) }))));
    });
    resealed.push({ column, rows: done });
  }

  if (unreadable.length > 0 && !leaveUnreadable) {
    throw new Error(`These cannot be read in the present store, so they cannot be moved: ${unreadable.join(', ')}. Nothing was changed. Give them a new value, or delete them; or repeat this with --leave-unreadable, and they stay lost.`);
  }
  if (unreadable.length > 0) say(`Left behind, because they cannot be read: ${unreadable.join(', ')}.`);

  const identities = await identitiesIn(client, to.store);
  await inTransaction(client, async () => {
    for (const { column, rows: changed } of resealed) await storeSealed(client, column, changed);
    // It is about versions at the old path, of which the new one has only the last.
    await client.query(`UPDATE "secret_refs" SET "pendingKvDestroyVersion" = NULL WHERE "pendingKvDestroyVersion" IS NOT NULL`);
    await client.query(`UPDATE "organization_vaults" v SET "vaultEntityId" = i."entityId" FROM unnest($1::uuid[], $2::text[]) AS i("organizationId", "entityId") WHERE v."organizationId" = i."organizationId"`, [
      identities.map((i) => i.organizationId),
      identities.map((i) => i.entityId),
    ]);
    await client.query(`DELETE FROM "secret_store_leftovers"`);
    await client.query(
      `INSERT INTO "secret_store_leftovers" ("store", "path") SELECT $1, p FROM (
         SELECT "vaultPath" FROM "secret_refs" UNION SELECT "vaultPath" FROM "secret_value_purges"
         UNION SELECT "credentialsVaultPath" FROM "connector_oauth_apps" WHERE "credentialsVaultPath" IS NOT NULL
         UNION SELECT "apiKeyVaultPath" FROM "assist_platform_configs" WHERE "apiKeyVaultPath" IS NOT NULL) AS old(p)`,
      [from.kind],
    );
    await client.query(`UPDATE "secret_store" SET "store" = $1, "since" = now()`, [to.kind]);
    await audit(client, 'WRITE', `all secrets were moved from ${from.kind} to ${to.kind}`);
  });
  return secrets.length;
}

/**
 * Deletes what the store that is no longer in use still has. First it reads every
 * secret in the one that is, and deletes nothing when one is missing that the old
 * one has. svc may run meanwhile, but no move.
 */
export async function deleteOld(client: pg.Client, active: SecretStore, old: { kind: SecretStoreKind; store: SecretStore }): Promise<number> {
  const only: string[] = [];
  await inBatches(await secretsInUse(client), async (batch) => {
    await Promise.all(
      batch.map(async ({ path, what }) => {
        if ((await valueAt(active, path)) === undefined && (await valueAt(old.store, path)) !== undefined) only.push(what);
      }),
    );
  });
  if (only.length > 0) throw new Error(`Nothing was deleted, because only the old store has these: ${only.join(', ')}.`);

  const paths = (await rows<{ path: string }>(client, `SELECT "path" FROM "secret_store_leftovers" WHERE "store" = $1`, [old.kind])).map(({ path }) => path);
  if (old.kind === 'builtin') {
    await inTransaction(client, async () => {
      await emptyBuiltinStore(client);
      await audit(client, 'DELETE', `${paths.length} secrets were deleted in the store that is no longer in use, builtin`);
    });
    return paths.length;
  }
  await inBatches(paths, (batch) => removePaths(client, old, batch));
  if (paths.length > 0) await audit(client, 'DELETE', `${paths.length} secrets were deleted in the store that is no longer in use, vault`);
  return paths.length;
}

/** The built-in store belongs to this master key from now on. Under another one, it may only have copies, which are made again. */
async function prepareBuiltin(client: pg.Client, inUse: SecretStoreKind, masterKeyId: string): Promise<void> {
  await client.query(`INSERT INTO "secret_store" ("store") VALUES ($1) ON CONFLICT DO NOTHING`, [inUse]);
  const state = (await readState(client))!;
  if (state.masterKeyId === masterKeyId) return;
  if (inUse === 'builtin') throw new Error(`The master key has the id ${masterKeyId}, but the secrets are under ${state.masterKeyId}. Put the right key back. Nothing was changed.`);
  await inTransaction(client, async () => {
    await emptyBuiltinStore(client);
    await client.query(`UPDATE "secret_store" SET "masterKeyId" = $1`, [masterKeyId]);
  });
}

/** Everything that svc would look for. Not what it has replaced or deleted and only keeps for a while: a backup that needs it needs the old store too. */
function secretsInUse(client: pg.Client): Promise<StoredSecret[]> {
  return rows<StoredSecret>(
    client,
    `SELECT "vaultPath" AS "path", 'secret ' || "secretRefId" AS "what" FROM "secret_refs"
     UNION ALL SELECT "credentialsVaultPath", 'OAuth app of ' || "vendor" FROM "connector_oauth_apps" WHERE "credentialsVaultPath" IS NOT NULL AND "deletedDate" IS NULL
     UNION ALL SELECT "apiKeyVaultPath", 'Assist key of the platform' FROM "assist_platform_configs" WHERE "apiKeyVaultPath" IS NOT NULL`,
  );
}

/** Copies that an earlier attempt has made, of secrets that were deleted since. Nobody would find them again. */
async function removeAbandoned(client: pg.Client, to: Move['to'], wanted: Set<string>): Promise<void> {
  const copied = await rows<{ path: string }>(client, `SELECT "path" FROM "secret_store_leftovers" WHERE "store" = $1`, [to.kind]);
  await inBatches(
    copied.map(({ path }) => path).filter((path) => !wanted.has(path)),
    (batch) => removePaths(client, to, batch),
  );
}

async function removePaths(client: pg.Client, { kind, store }: Move['to'], paths: string[]): Promise<void> {
  await Promise.all(paths.map((path) => store.kvDeleteMetadata(path, CONTEXT, notRecorded)));
  await client.query(`DELETE FROM "secret_store_leftovers" WHERE "store" = $1 AND "path" = ANY($2::text[])`, [kind, paths]);
}

async function copyValue(from: SecretStore, to: SecretStore, path: string): Promise<void> {
  const { value } = await from.kvReadVersion(path);
  const there = await to.kvReadVersion(path).catch(undefinedIfMissing);
  // More than one version: there may be older values below it, which must not come back with this one.
  if (there?.value === value && there.version === 1) return;
  await to.kvDeleteMetadata(path, CONTEXT, notRecorded);
  await to.kvWriteVersion(path, value);
  if ((await valueAt(to, path)) !== value) throw new Error(`The copy of ${path} does not read back. Nothing was changed.`);
}

const undefinedIfMissing = (err: unknown): undefined => {
  if (!(err instanceof NotFoundException)) throw err;
};
const valueAt = async (store: SecretStore, path: string): Promise<string | undefined> => (await store.kvReadVersion(path).catch(undefinedIfMissing))?.value;

/**
 * The same keys in the other store, with at least as many versions: the version in
 * use is recorded in `organization_vaults`, and a key change expects that the store
 * is not behind it. Only the last one encrypts anything.
 */
async function copyKeys(client: pg.Client, from: SecretStore, to: SecretStore, orUnreadable: (what: string, work: () => Promise<void>) => Promise<void>): Promise<void> {
  const keys = await rows<{ name: string; kekVersion: number }>(
    client,
    `SELECT "transitKeyName" AS "name", "kekVersion" FROM "organization_vaults" WHERE "status" IN ('ACTIVE', 'LOCKED')
     UNION SELECT "sealTransitKeyName", 1 FROM "organization_vaults" WHERE "status" IN ('ACTIVE', 'LOCKED') AND "sealTransitKeyName" IS NOT NULL`,
  );
  for (const { name, kekVersion } of keys) {
    await orUnreadable(`key ${name}`, async () => {
      const versions = Math.max(kekVersion, await from.transitReadLatestVersion(name));
      await to.transitCreateKey(name);
      for (let latest = await to.transitReadLatestVersion(name); latest < versions; latest++) await to.transitRotateKey(name);
    });
  }
}

/** Without those of a STRANDED vault, whose key is gone. They stay as they are, and so does its status. */
function sealedRows(client: pg.Client, { table, id, sealed, key }: SealedColumn): Promise<Sealed[]> {
  return rows<Sealed>(
    client,
    `SELECT t."${id}" AS "id", t."organizationId", ${key} AS "key", t."${sealed}" AS "sealed"
       FROM "${table}" t JOIN "organization_vaults" v ON v."organizationId" = t."organizationId" AND v."status" IN ('ACTIVE', 'LOCKED')
      WHERE t."${sealed}" IS NOT NULL AND ${key} IS NOT NULL`,
  );
}

async function sealAgain(from: SecretStore, to: SecretStore, row: Sealed): Promise<string> {
  const inner = await openOuterLayer(from, row);
  const sealed = await to.transitEncrypt(row.key, inner);
  const back = await openOuterLayer(to, { ...row, sealed });
  const same = back.equals(inner);
  inner.fill(0);
  back.fill(0);
  if (!same) throw new Error(`What is under the key ${row.key} does not read back. Nothing was changed.`);
  return sealed;
}

/** As svc does it: the key of an organization only with a token for that, the one for the automatic unlock with its own right (vault/svc-policy.hcl). */
async function openOuterLayer(store: SecretStore, { key, organizationId, sealed }: Sealed): Promise<Buffer> {
  return key.startsWith('org-unseal-') ? store.transitDecryptServiceToken(key, sealed) : store.transitDecrypt(key, sealed, { childToken: await decryptToken(store, organizationId) });
}

async function storeSealed(client: pg.Client, { table, id, sealed }: SealedColumn, changed: Sealed[]): Promise<void> {
  await client.query(`UPDATE "${table}" t SET "${sealed}" = s."sealed" FROM unnest($1::uuid[], $2::text[]) AS s("id", "sealed") WHERE t."${id}" = s."id"`, [changed.map((r) => r.id), changed.map((r) => r.sealed)]);
  // The trigger takes another wrapped key for a new value (CreateVaultHandoversAndSecretValuePurges), and this is the same one.
  if (table === 'secret_refs') await client.query(`UPDATE "secret_refs" SET "valueVersion" = "valueVersion" - 1 WHERE "secretRefId" = ANY($1::uuid[])`, [changed.map((r) => r.id)]);
}

/** Only Vault has identities. Organizations that got their vault in the built-in store have none yet. */
async function identitiesIn(client: pg.Client, to: SecretStore): Promise<Array<{ organizationId: string; entityId: string }>> {
  const found: Array<{ organizationId: string; entityId: string }> = [];
  for (const { organizationId } of await rows<{ organizationId: string }>(client, `SELECT "organizationId" FROM "organization_vaults" WHERE "status" IN ('ACTIVE', 'LOCKED')`)) {
    const { entityId } = await to.identityCreateEntity(`kf-org-${organizationId}`, { org_id: organizationId });
    if (entityId) found.push({ organizationId, entityId });
  }
  return found;
}

/** It is gone or does not decrypt. Not that the store refuses svc, or cannot be reached: then everything would count as lost. */
const isUnreadable = (err: unknown): boolean => err instanceof NotFoundException || err instanceof UnreadableValueError || (err instanceof VaultOperationError && [400, 404].includes(err.vaultStatus));

async function audit(client: pg.Client, action: 'WRITE' | 'DELETE', what: string): Promise<void> {
  await client.query(`INSERT INTO "secret_access_logs" ("actorType", "actorId", "action", "source", "succeeded", "errorReason") VALUES ('SYSTEM', $1, $2, 'SVC', true, $3)`, [ACTOR, action, what]);
}

async function rows<T extends pg.QueryResultRow>(client: pg.Client, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query<T>(sql, params)).rows;
}

async function inBatches<T>(items: T[], work: (batch: T[]) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) await work(items.slice(i, i + BATCH));
}

async function inTransaction(client: pg.Client, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await work();
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
