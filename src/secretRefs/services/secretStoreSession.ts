import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util.js';
import { buildPgConnection } from '../../shared/config/dbConnection.js';
import { DEFAULT_POOL_CONNECTION_TIMEOUT_MS, pgSessionExtra, poolConnectionTimeoutMs } from '../../shared/config/dbPoolConfig.js';
import type { SecretStoreKind } from '../secretStore.config.js';

/** Held, shared, by every running svc, and alone by whatever moves the secrets or changes the master key. */
const STORE_LOCK = computeAdvisoryLockKey('secret-store', 'in-use');
const RECONNECT_MS = 1_000;

/** The store that an svc is configured for. */
export type StoreInUse = { kind: 'vault' } | { kind: 'builtin'; masterKeyId: string };

/** The row of `secret_store`. */
export interface StoreState {
  store: SecretStoreKind;
  masterKeyId: string | null;
}

export const README_SECTION = 'See "Where secrets are stored" in the README.';
const NAMES: Record<SecretStoreKind, string> = { vault: 'HashiCorp Vault', builtin: 'the built-in store in Postgres' };

/** One connection by itself, whose locks end with it. */
export async function connectAlone(): Promise<pg.Client> {
  const { username, ...connection } = buildPgConnection('primary');
  const client = new pg.Client({
    ...connection,
    user: username,
    application_name: 'kf-secret-store',
    connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
    keepAlive: true,
    // With keepalive, so that the server soon lets go of the lock of an svc that has vanished.
    ...pgSessionExtra(process.env.DB_STATEMENT_TIMEOUT_MS),
  });
  // Without a listener, the loss of the connection would end the process. Whoever needs to know adds another one.
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

async function tryLock(client: pg.Client, mode: '' | '_shared'): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock${mode}($1) AS "locked"`, [STORE_LOCK]);
  return rows[0].locked;
}

/**
 * Runs `work` while no svc runs and none can start. The lock ends with the
 * connection, so what changes the database over must go through `client`.
 */
export const whileNoSvcRuns = <T>(work: (client: pg.Client) => Promise<T>): Promise<T> => withLock('', 'svc is running, or another command of this kind. Stop every instance of svc first, and start them again afterwards.', work);

/** Runs `work` while the secrets stay in the store where they are. svc may run. */
export const whileNothingMoves = <T>(work: (client: pg.Client) => Promise<T>): Promise<T> => withLock('_shared', 'The secrets are being moved, or their master key is being changed. Repeat this when that has ended.', work);

async function withLock<T>(mode: '' | '_shared', refusal: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connectAlone();
  try {
    if (!(await tryLock(client, mode))) throw new Error(refusal);
    return await work(client);
  } finally {
    await client.end();
  }
}

export async function readState(client: pg.Client): Promise<StoreState | undefined> {
  return (await client.query<StoreState>(`SELECT "store", "masterKeyId" FROM "secret_store"`)).rows[0];
}

/** Everything in the built-in store. Only when it is not the one in use, or nothing refers to it. */
export async function emptyBuiltinStore(client: pg.Client): Promise<void> {
  for (const table of ['secret_store_paths', 'secret_store_keys', 'secret_store_data_keys']) await client.query(`DELETE FROM "${table}"`);
  await client.query(`DELETE FROM "secret_store_leftovers" WHERE "store" = 'builtin'`);
  await client.query(`UPDATE "secret_store" SET "masterKeyId" = NULL`);
}

/**
 * Makes sure that svc works with the store that has the secrets.
 *
 * The database says which one that is, since the first start. A start with another
 * one, or with another master key, fails: every secret would look as if it were
 * missing, and new ones would go where nobody looks later. Only as long as there
 * is not a single secret, the setting may still change.
 *
 * While svc runs, this holds a lock, so that nothing can move the secrets away
 * under it. If its connection is lost, it takes the lock again, and ends the
 * process if the secrets have been moved in the meantime.
 */
@Injectable()
export class SecretStoreSession implements OnApplicationShutdown {
  private readonly logger = new Logger(SecretStoreSession.name);
  private client?: pg.Client;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly wanted: StoreInUse,
    /** How the process ends when the secrets are elsewhere by now. */
    private readonly stop: () => void = () => void process.kill(process.pid, 'SIGTERM'),
  ) {}

  async open(): Promise<this> {
    await this.connect();
    const { rows } = await this.client!.query<{ n: number }>(`SELECT count(*)::int AS "n" FROM "secret_store_leftovers" WHERE "store" <> $1`, [this.wanted.kind]);
    if (rows[0].n > 0)
      this.logger.warn(`The store that is not in use still has ${rows[0].n} secret(s), from before they were moved or from a move that did not end. When all works, delete them: \`npm run secret-store:prod -- delete-old\`. ${README_SECTION}`);
    this.logger.log(`secrets are in ${NAMES[this.wanted.kind]}${this.wanted.kind === 'builtin' ? `, master key ${this.wanted.masterKeyId}` : ''}`);
    return this;
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.client?.end().catch(() => undefined);
  }

  private async connect(): Promise<void> {
    const client = await connectAlone();
    try {
      if (!(await tryLock(client, '_shared'))) throw new WrongStoreError('The secrets are being moved to another store, or their master key is being changed. Start svc when that has ended.');
      const problem = await problemOf(client, this.wanted);
      if (problem && !(await this.adopt(client))) throw new WrongStoreError(problem);
    } catch (err) {
      await client.end().catch(() => undefined);
      throw err;
    }
    this.client = client;
    client.once('end', () => this.reconnectLater());
  }

  /** The store or its key is another one than before, which is right only when there is nothing in it and no other svc uses it. */
  private async adopt(client: pg.Client): Promise<boolean> {
    if (await hasSecrets(client)) return false;
    await client.query('SELECT pg_advisory_unlock_shared($1)', [STORE_LOCK]);
    if (!(await tryLock(client, ''))) return false;
    await client.query('BEGIN');
    const adopted = !(await hasSecrets(client));
    if (adopted) {
      await emptyBuiltinStore(client);
      await client.query(`UPDATE "secret_store" SET "store" = $1, "masterKeyId" = $2, "since" = now()`, [this.wanted.kind, this.wanted.kind === 'builtin' ? this.wanted.masterKeyId : null]);
    }
    await client.query('COMMIT');
    // Shared again before the other one is let go, so that nobody comes in between.
    await tryLock(client, '_shared');
    await client.query('SELECT pg_advisory_unlock($1)', [STORE_LOCK]);
    return adopted;
  }

  private reconnectLater(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.connect().catch((err: unknown) => {
        if (!(err instanceof WrongStoreError)) return this.reconnectLater();
        this.logger.error(`svc stops: ${err.message}`);
        this.stop();
      });
    }, RECONNECT_MS);
    this.timer.unref();
  }
}

class WrongStoreError extends Error {}

async function problemOf(client: pg.Client, wanted: StoreInUse): Promise<string | undefined> {
  // The first start of an installation decides. The second of two at the same time reads what the first has written.
  await client.query(`INSERT INTO "secret_store" ("store") VALUES ($1) ON CONFLICT DO NOTHING`, [wanted.kind]);
  if (wanted.kind === 'builtin') await client.query(`UPDATE "secret_store" SET "masterKeyId" = $1 WHERE "store" = 'builtin' AND "masterKeyId" IS NULL`, [wanted.masterKeyId]);
  const { store, masterKeyId } = (await readState(client))!;
  if (store !== wanted.kind) {
    return `SECRET_STORE is "${wanted.kind}"${process.env.SECRET_STORE?.trim() ? '' : ' (because it is not set)'}, but the secrets of this database are in ${NAMES[store]}. Set SECRET_STORE=${store}, or move them first. Nothing was changed. ${README_SECTION}`;
  }
  if (wanted.kind === 'builtin' && masterKeyId !== wanted.masterKeyId) {
    return `The master key of SECRET_STORE_KEY_FILE or SECRET_STORE_KEY is not the one that the secrets of this database are encrypted with: it has the id ${wanted.masterKeyId}, and they need ${masterKeyId}. Put the right key back. Nothing was changed. ${README_SECTION}`;
  }
  return undefined;
}

/** Whether anything refers to a value or key in the store. */
async function hasSecrets(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(`SELECT
       EXISTS (SELECT 1 FROM "secret_refs") OR EXISTS (SELECT 1 FROM "secret_value_purges")
    OR EXISTS (SELECT 1 FROM "organization_vaults" WHERE "status" <> 'UNINITIALIZED')
    OR EXISTS (SELECT 1 FROM "connector_oauth_apps" WHERE "credentialsVaultPath" IS NOT NULL)
    OR EXISTS (SELECT 1 FROM "assist_platform_configs" WHERE "apiKeyVaultPath" IS NOT NULL) AS "found"`);
  return rows[0].found;
}
