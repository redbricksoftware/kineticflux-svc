import { randomBytes } from 'node:crypto';
import { HttpException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { SecretAccessActionENUM, uuidv7 } from '@kineticflux/shared-dto';
import type { DataSource, EntityManager } from 'typeorm';
import { isDbUnavailableError } from '../../shared/errors/infraUnavailable.js';
import { type AccessContext, type RecordAccess, SecretStore, type StoredVersion, VALUE_MISSING_MESSAGE, VaultOperationError, VaultUnavailableException } from '../services/secretStore.js';
import { type Belonging, CannotOpenError, type MasterKey, open, seal, type WrappedDataKey } from './masterKey.js';

/** How many versions of a value are kept, as in Vault. */
const KEPT_VERSIONS = 10;

/** It is there, and does not decrypt. Not "missing": a caller must not go on as if there were no secret. */
export class UnreadableValueError extends InternalServerErrorException {}

export interface BuiltinSecretStoreDeps {
  /**
   * Connections of its own. Callers use the store while they hold one of the
   * application's, and if it needed a second one from the same pool, enough of
   * them at once would wait for each other (svc-101-03). The store itself never
   * waits for a connection of the application while it holds one.
   */
  dataSource: DataSource;
  masterKey: MasterKey;
  recordAccess: RecordAccess;
}

type Db = Pick<EntityManager, 'query'>;
type ValueRow = WrappedDataKey & { path: string; version: number; sealed: Buffer | null; createdAt: Date; deletedAt: Date | null };
type KeyVersionRow = WrappedDataKey & { version: number; sealed: Buffer };

/**
 * Secrets in Postgres, encrypted with keys that Postgres does not have.
 *
 *     master key  (a file or variable, never in the database)
 *       └ data key of each organization, and one of the platform
 *           ├ values, each version by itself
 *           └ the keys that Vault calls Transit keys, each version by itself
 *
 * Each of them is sealed to its place (organization, name, version): a row that is
 * put in the place of another does not open. What that cannot show is that somebody
 * has put back an older state of the same rows.
 *
 * All else is as with Vault, also what an organization's own vault adds: its
 * secrets come here encrypted under a key that only its token makes.
 *
 * A data key is unwrapped for each use and overwritten after it. That costs
 * microseconds, and there is no cache that could be out of date or be read.
 */
export class BuiltinSecretStore extends SecretStore {
  constructor(private readonly deps: BuiltinSecretStoreDeps) {
    super();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.deps.dataSource.destroy();
  }

  /** Throws unless the store answers and has this master key. For the health page. */
  async check(): Promise<void> {
    const [state] = await this.attempt('check', () => this.db.query<Array<{ masterKeyId: string | null }>>(`SELECT "masterKeyId" FROM "secret_store"`));
    if (state?.masterKeyId !== this.deps.masterKey.id) throw new Error('the database has another master key by now');
  }

  // --- values ---

  async read(path: string, ctx: AccessContext): Promise<string> {
    return this.recorded('read', SecretAccessActionENUM.READ, ctx, async () => {
      const row = await this.findVersion(path);
      if (!isReadable(row)) throw new VaultOperationError('The secret store has no value at the requested path', 404);
      return this.openValue(row);
    });
  }

  async readWithVersion(path: string, ctx: AccessContext): Promise<StoredVersion> {
    return this.recorded('read', SecretAccessActionENUM.READ, ctx, async () => {
      const row = await this.findVersion(path);
      // Without a row, the version may still be known: of more than are kept, all were destroyed.
      if (!row) return { value: null, version: await this.currentVersion(path), writtenAt: null };
      return { value: isReadable(row) ? this.openValue(row) : null, version: row.version, writtenAt: row.createdAt };
    });
  }

  async write(path: string, value: string, ctx: AccessContext): Promise<void> {
    await this.recorded('write', SecretAccessActionENUM.WRITE, ctx, () => this.addVersion(path, value));
  }

  async writeAtVersion(path: string, value: string, version: number, ctx: AccessContext): Promise<number | null> {
    return this.recorded('write', SecretAccessActionENUM.WRITE, ctx, () => this.addVersion(path, value, version));
  }

  async delete(path: string, ctx: AccessContext): Promise<void> {
    await this.recorded('delete', SecretAccessActionENUM.DELETE, ctx, () =>
      this.db.query(`UPDATE "secret_store_values" v SET "deletedAt" = now() FROM "secret_store_paths" p WHERE p."path" = $1 AND v."path" = p."path" AND v."version" = p."currentVersion" AND v."deletedAt" IS NULL`, [path]),
    );
  }

  async kvDeleteMetadata(path: string, ctx: AccessContext, recordAccess = this.deps.recordAccess): Promise<void> {
    await this.recorded('delete', SecretAccessActionENUM.DELETE, ctx, () => this.db.query(`DELETE FROM "secret_store_paths" WHERE "path" = $1`, [path]), recordAccess);
  }

  async destroyVersions(path: string, versions: number[], ctx: AccessContext): Promise<void> {
    await this.recorded('destroy', SecretAccessActionENUM.DELETE, ctx, () => this.destroy(path, versions));
  }

  async kvWriteVersion(path: string, value: string): Promise<{ version: number }> {
    return { version: (await this.attempt('write', () => this.addVersion(path, value)))! };
  }

  async kvReadVersion(path: string, version?: number): Promise<{ value: string; version: number }> {
    return this.attempt('read', async () => {
      const row = await this.findVersion(path, version);
      if (!isReadable(row)) throw new NotFoundException(VALUE_MISSING_MESSAGE);
      return { value: this.openValue(row), version: row.version };
    });
  }

  async kvDestroyVersions(path: string, versions: number[]): Promise<void> {
    await this.attempt('destroy', () => this.destroy(path, versions));
  }

  async kvCurrentVersion(path: string): Promise<number> {
    return this.attempt('read', () => this.currentVersion(path));
  }

  /** No svc that migrated secrets in place has ever used this store. */
  kvReadCustomMetadata(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }

  private async findVersion(path: string, version?: number): Promise<ValueRow | undefined> {
    const [row] = await this.db.query<Array<ValueRow | undefined>>(
      `SELECT v."path", v."version", v."sealed", v."createdAt", v."deletedAt", k."dataKeyId", k."organizationId", k."masterKeyId", k."wrappedKey"
         FROM "secret_store_paths" p
         JOIN "secret_store_values" v ON v."path" = p."path" AND v."version" = COALESCE($2, p."currentVersion")
         JOIN "secret_store_data_keys" k ON k."dataKeyId" = v."dataKeyId"
        WHERE p."path" = $1`,
      [path, version ?? null],
    );
    return row;
  }

  private async currentVersion(path: string): Promise<number> {
    const [row] = await this.db.query<Array<{ currentVersion: number } | undefined>>(`SELECT "currentVersion" FROM "secret_store_paths" WHERE "path" = $1`, [path]);
    return row?.currentVersion ?? 0;
  }

  /** Null when the path does not have the `expected` version. */
  private async addVersion(path: string, value: string, expected?: number): Promise<number | null> {
    return this.db.transaction(async (em) => {
      // An update that changes nothing, for its lock: writers of one path come one after another.
      const [{ currentVersion }] = await em.query<Array<{ currentVersion: number }>>(`INSERT INTO "secret_store_paths" ("path") VALUES ($1) ON CONFLICT ("path") DO UPDATE SET "path" = EXCLUDED."path" RETURNING "currentVersion"`, [path]);
      if (expected !== undefined && expected !== currentVersion) {
        if (currentVersion === 0) await em.query(`DELETE FROM "secret_store_paths" WHERE "path" = $1`, [path]);
        return null;
      }
      const version = currentVersion + 1;
      const dataKey = await this.dataKeyFor(em, organizationOf(path));
      const sealed = this.withKey(dataKey, (key) => seal(key, Buffer.from(value, 'utf8'), belongingOfValue(dataKey, path, version)));
      await em.query(`INSERT INTO "secret_store_values" ("path", "version", "dataKeyId", "sealed") VALUES ($1, $2, $3, $4)`, [path, version, dataKey.dataKeyId, sealed]);
      await em.query(`UPDATE "secret_store_paths" SET "currentVersion" = $2 WHERE "path" = $1`, [path, version]);
      await em.query(`DELETE FROM "secret_store_values" WHERE "path" = $1 AND "version" <= $2`, [path, version - KEPT_VERSIONS]);
      return version;
    });
  }

  private async destroy(path: string, versions: number[]): Promise<void> {
    await this.db.query(`UPDATE "secret_store_values" SET "sealed" = NULL WHERE "path" = $1 AND "version" = ANY($2::int[])`, [path, versions]);
  }

  private openValue(row: ValueRow & { sealed: Buffer }): string {
    return this.withKey(row, (key) => {
      const value = open(key, row.sealed, belongingOfValue(row, row.path, row.version));
      try {
        return value.toString('utf8');
      } finally {
        value.fill(0);
      }
    });
  }

  // --- keys ---

  async transitCreateKey(name: string): Promise<void> {
    await this.attempt('create key', () =>
      this.db.transaction(async (em) => {
        const added = await em.query<unknown[]>(`INSERT INTO "secret_store_keys" ("name") VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1`, [name]);
        if (added.length > 0) await this.addKeyVersion(em, name, 1);
      }),
    );
  }

  async transitRotateKey(name: string): Promise<void> {
    await this.attempt('rotate key', () =>
      this.db.transaction(async (em) => {
        const [key] = await em.query<unknown[]>(`SELECT 1 FROM "secret_store_keys" WHERE "name" = $1 FOR UPDATE`, [name]);
        if (!key) throw noSuchKey();
        await this.addKeyVersion(em, name, (await this.keyVersion(em, name)).version + 1);
      }),
    );
  }

  async transitEncrypt(name: string, plaintext: Buffer): Promise<string> {
    return this.attempt('encrypt', async () => {
      const row = await this.keyVersion(this.db, name);
      return `builtin:v${row.version}:${this.withKeyVersion(row, name, (key) => seal(key, plaintext, belongingOfCiphertext(name, row.version))).toString('base64')}`;
    });
  }

  async transitDecrypt(name: string, ciphertext: string): Promise<Buffer> {
    return this.attempt('decrypt', async () => {
      const [, version, sealed] = /^builtin:v(\d{1,9}):([A-Za-z0-9+/=]+)$/.exec(ciphertext) ?? [];
      if (!sealed) throw new VaultOperationError('This was not encrypted by the built-in secret store', 400, 'other');
      const row = await this.keyVersion(this.db, name, Number(version));
      return this.withKeyVersion(row, name, (key) => open(key, Buffer.from(sealed, 'base64'), belongingOfCiphertext(name, row.version)));
    });
  }

  /** There is one right to use this store, that of svc, and no second one to give away. */
  transitDecryptServiceToken(name: string, ciphertext: string): Promise<Buffer> {
    return this.transitDecrypt(name, ciphertext);
  }

  tokenCreate(): Promise<{ clientToken: string }> {
    return Promise.resolve({ clientToken: '' });
  }

  identityCreateEntity(): Promise<{ entityId?: string }> {
    return Promise.resolve({});
  }

  async transitReadLatestVersion(name: string): Promise<number> {
    return this.attempt('read key', async () => (await this.keyVersion(this.db, name)).version);
  }

  async transitReadMinDecryptionVersion(name: string): Promise<number> {
    return this.attempt('read key', async () => {
      const [key] = await this.db.query<Array<{ minDecryptionVersion: number } | undefined>>(`SELECT "minDecryptionVersion" FROM "secret_store_keys" WHERE "name" = $1`, [name]);
      if (!key) throw noSuchKey();
      return key.minDecryptionVersion;
    });
  }

  /** The versions below the limit are deleted, so unlike in Vault, it cannot be lowered again. */
  async transitConfigKey(name: string, { minDecryptionVersion: limit }: { minDecryptionVersion?: number }): Promise<void> {
    if (limit === undefined || !Number.isInteger(limit) || limit < 1) throw new InternalServerErrorException('transitConfigKey requires a positive integer minDecryptionVersion');
    await this.attempt('configure key', () =>
      this.db.transaction(async (em) => {
        const [key] = await em.query<unknown[]>(`SELECT 1 FROM "secret_store_keys" WHERE "name" = $1 FOR UPDATE`, [name]);
        if (!key) throw noSuchKey();
        if (limit > (await this.keyVersion(em, name)).version) throw new VaultOperationError('The key has no such version', 400, 'other');
        await em.query(`UPDATE "secret_store_keys" SET "minDecryptionVersion" = GREATEST("minDecryptionVersion", $2) WHERE "name" = $1`, [name, limit]);
        await em.query(`DELETE FROM "secret_store_key_versions" WHERE "name" = $1 AND "version" < $2`, [name, limit]);
      }),
    );
  }

  async transitListKeys(): Promise<string[]> {
    const keys = await this.attempt('list keys', () => this.db.query<Array<{ name: string }>>(`SELECT "name" FROM "secret_store_keys" ORDER BY "name"`));
    return keys.map(({ name }) => name);
  }

  private async addKeyVersion(em: EntityManager, name: string, version: number): Promise<void> {
    const dataKey = await this.dataKeyFor(em, organizationOfKey(name));
    const material = randomBytes(32);
    try {
      const sealed = this.withKey(dataKey, (key) => seal(key, material, belongingOfKey(dataKey, name, version)));
      await em.query(`INSERT INTO "secret_store_key_versions" ("name", "version", "dataKeyId", "sealed") VALUES ($1, $2, $3, $4)`, [name, version, dataKey.dataKeyId, sealed]);
    } finally {
      material.fill(0);
    }
  }

  /** The last version when none is given. */
  private async keyVersion(db: Db, name: string, version?: number): Promise<KeyVersionRow> {
    const [row] = await db.query<Array<KeyVersionRow | undefined>>(
      `SELECT v."version", v."sealed", k."dataKeyId", k."organizationId", k."masterKeyId", k."wrappedKey"
         FROM "secret_store_key_versions" v JOIN "secret_store_data_keys" k ON k."dataKeyId" = v."dataKeyId"
        WHERE v."name" = $1 AND ($2::int IS NULL OR v."version" = $2) ORDER BY v."version" DESC LIMIT 1`,
      [name, version ?? null],
    );
    if (!row) throw version === undefined ? noSuchKey() : new VaultOperationError('The secret store does not have this key, or no longer this version of it', 400, 'other');
    return row;
  }

  private withKeyVersion<T>(row: KeyVersionRow, name: string, use: (key: Buffer) => T): T {
    return this.withKey(row, (dataKey) => {
      const key = open(dataKey, row.sealed, belongingOfKey(row, name, row.version));
      try {
        return use(key);
      } finally {
        key.fill(0);
      }
    });
  }

  // --- data keys ---

  private async dataKeyFor(em: EntityManager, organizationId: string | null): Promise<WrappedDataKey> {
    const find = async () => (await em.query<Array<WrappedDataKey | undefined>>(`SELECT "dataKeyId", "organizationId", "masterKeyId", "wrappedKey" FROM "secret_store_data_keys" WHERE "organizationId" IS NOT DISTINCT FROM $1`, [organizationId]))[0];
    const found = await find();
    if (found) return found;
    const fresh = randomBytes(32);
    const { dataKeyId, masterKeyId, wrappedKey } = this.deps.masterKey.wrap(fresh, { dataKeyId: uuidv7(), organizationId });
    fresh.fill(0);
    await em.query(`INSERT INTO "secret_store_data_keys" ("dataKeyId", "organizationId", "masterKeyId", "wrappedKey") VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [dataKeyId, organizationId, masterKeyId, wrappedKey]);
    // Not `fresh`: somebody else may have been first.
    return (await find())!;
  }

  private withKey<T>(wrapped: WrappedDataKey, use: (key: Buffer) => T): T {
    const key = this.deps.masterKey.unwrap(wrapped);
    try {
      return use(key);
    } finally {
      key.fill(0);
    }
  }

  // --- failures and the audit log ---

  private get db(): DataSource {
    return this.deps.dataSource;
  }

  /** Errors as VaultClient has them. A message can reach a client, so it never says what the database said. */
  private async attempt<T>(op: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof HttpException) throw err;
      if (err instanceof CannotOpenError) throw new UnreadableValueError(`The secret store could not ${op}: ${err.message}`);
      if (isDbUnavailableError(err)) throw new VaultUnavailableException(`The secret store could not ${op}: its database cannot be reached`, 0);
      throw new InternalServerErrorException(`The secret store could not ${op}`, { cause: err });
    }
  }

  private async recorded<T>(op: string, action: SecretAccessActionENUM, ctx: AccessContext, work: () => Promise<T>, recordAccess = this.deps.recordAccess): Promise<T> {
    let result: T;
    try {
      result = await this.attempt(op, work);
    } catch (err) {
      await recordAccess({ ...ctx, action, succeeded: false, errorReason: (err as Error).message, ts: new Date() });
      throw err;
    }
    await recordAccess({ ...ctx, action, succeeded: true, ts: new Date() });
    return result;
  }
}

const isReadable = (row: ValueRow | undefined): row is ValueRow & { sealed: Buffer } => row != null && row.sealed !== null && row.deletedAt === null;
const noSuchKey = () => new VaultOperationError('The secret store has no such key', 404, 'other');

const belongingOfValue = ({ organizationId }: WrappedDataKey, path: string, version: number): Belonging => ['value', organizationId, path, version];
const belongingOfKey = ({ organizationId }: WrappedDataKey, name: string, version: number): Belonging => ['key', organizationId, name, version];
const belongingOfCiphertext = (name: string, version: number): Belonging => ['ciphertext', name, version];

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** Whose data key it gets. Null is the platform. */
const organizationOf = (path: string): string | null => new RegExp(`^orgs/(${UUID})/`, 'i').exec(path)?.[1].toLowerCase() ?? null;
const organizationOfKey = (name: string): string | null => new RegExp(`^org-[a-z]+-(${UUID})$`, 'i').exec(name)?.[1].toLowerCase() ?? null;
