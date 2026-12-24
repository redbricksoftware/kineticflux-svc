/**
 * Jest globalSetup callback — runs ONCE before any e2e suite resolves imports.
 *
 * Boots the shared Vault testcontainer and stashes its handle on the Node
 * `globalThis` so globalTeardown can reach it. Also publishes the connection
 * details onto `process.env.VAULT_ADDR` + `process.env.VAULT_TOKEN` so that
 * the production `secretRefs.module.ts` wiring (which reads those env vars at
 * module construction time) points the real `VaultClient` at the container.
 *
 * Set `KF_E2E_VAULT=skip` to bypass — useful when running e2e on a host
 * without Docker. The three orgVault suites will detect this and call
 * `describe.skip` cleanly.
 */
// globalSetup runs in jest's MAIN process, where the `dotenv/config` setupFile
// (which runs per-worker) has NOT executed — so the real local DB_USER/DB_PASSWORD
// from .env aren't in process.env yet, and createWorkerDatabases would fall back
// to postgres/postgres and fail auth against the dev Postgres. Load .env here too
// (non-overriding: the npm script's DB_NAME=kineticflux_svc_test still wins; a
// no-op in CI, which has no .env and supplies DB creds via the workflow env).
import 'dotenv/config';
import pg from 'pg';
import { migrateDatabase } from './helpers/migrateDatabase.js';
import { startVault, type VaultHandle } from './helpers/vaultTestcontainer.js';

declare global {
  var __KF_VAULT_HANDLE: VaultHandle | undefined;
}

/** Also for a direct `jest --config`, which skips the DB_NAME of the npm scripts. */
function testDatabase(): string {
  const name = process.env.DB_NAME ?? 'kineticflux_svc_test';
  if (!name.endsWith('_test')) throw new Error(`Refusing to use "${name}": tests need a database whose name ends in _test.`);
  return name;
}

/** Stops when none is given: the databases of the tests are dropped and made anew, and the one on localhost:5432 may be somebody's own. */
export function postgresOfTests(env: NodeJS.ProcessEnv): pg.ClientConfig {
  if (!env.DB_HOST || !env.DB_PORT) throw new Error('These tests need a Postgres: set DB_HOST and DB_PORT, in .env or for this command. None is taken by default.');
  return {
    host: env.DB_HOST,
    port: Number(env.DB_PORT),
    user: env.DB_USER ?? 'postgres',
    password: env.DB_PASSWORD ?? 'postgres',
  };
}

/** CI has a Redis of its own on localhost:6379 and does not name it. Anywhere else, that one is somebody's own. */
export function assertRedisGiven(env: NodeJS.ProcessEnv): void {
  if (!env.REDIS_URL && !env.CI) throw new Error('These tests need a Redis: set REDIS_URL, in .env or for this command (REDIS_HOST and REDIS_PORT are not read). None is taken by default.');
}

function adminClient(): pg.Client {
  return new pg.Client({ ...postgresOfTests(process.env), database: 'postgres' });
}

/**
 * Pre-create the per-jest-worker test databases (`<base>_w1.._w4`) for the
 * parallel e2e tier (TRTO Task C). Runs in jest's MAIN process BEFORE any
 * setupFile, so `process.env.DB_NAME` here is still the un-suffixed base — the
 * worker suffix is applied later, per worker, in setup-env-vars.ts.
 *
 * Drop-and-recreate every run = a deterministic clean slate. The first one is
 * migrated with the command that a deployment uses, the others are copies of it. Connects to the admin `postgres` database using the exact DB_* env
 * defaults app.module.ts reads (DB_HOST/DB_PORT/DB_USER/DB_PASSWORD). Four DBs
 * cover jest-e2e.json's `maxWorkers: 4`; the serial residual pass uses `_w1`.
 */
async function createWorkerDatabases(): Promise<void> {
  const base = testDatabase();
  const admin = adminClient();
  await admin.connect();
  try {
    for (let w = 1; w <= 4; w++) {
      const name = `${base}_w${w}`;
      // FORCE terminates any lingering connections (e.g. a pool a prior run
      // failed to drain) so the DROP can't hang. Requires Postgres 13+.
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(w === 1 ? `CREATE DATABASE "${name}"` : `CREATE DATABASE "${name}" TEMPLATE "${base}_w1"`);
      if (w === 1) await migrateDatabase({ DB_NAME: name });
    }
    console.log(`[e2e-dbs] (re)created ${base}_w1..${base}_w4`);
  } finally {
    await admin.end();
  }
}

/** The integration tier keeps one database. It is created and migrated here, never emptied. */
async function migrateIntegrationDatabase(): Promise<void> {
  const name = testDatabase();
  const admin = adminClient();
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  await migrateDatabase({ DB_NAME: name });
}

export default async function setup(): Promise<void> {
  assertRedisGiven(process.env);
  // Databases first — needed even when Vault is skipped (KF_E2E_VAULT=skip).
  if (process.env.KF_INT_TIER === '1') await migrateIntegrationDatabase();
  else await createWorkerDatabases();

  if (process.env.KF_E2E_VAULT === 'skip') {
    // Explicit skip: the suites read KF_E2E_VAULT, and useClosedServices() gives every worker an address where no Vault is.
    console.log('[vault-e2e] KF_E2E_VAULT=skip — skipping testcontainer boot; orgVault suites will describe.skip.');
    return;
  }

  // The default vault-init artefact path can break a fresh testcontainer if a
  // developer has a local file at `~/.kineticflux/vault-init.json` (the auto-
  // unsealer would try to apply the wrong unseal key). Dev-mode Vault is
  // already unsealed, so the unsealer's seal-status check no-ops harmlessly
  // — but pointing the path at a guaranteed-missing file removes even that
  // best-effort fetch from the boot path.
  process.env.KF_VAULT_INIT_FILE = '/var/empty/kf-e2e-no-vault-init-file';

  try {
    const handle = await startVault();
    globalThis.__KF_VAULT_HANDLE = handle;
    process.env.VAULT_ADDR = handle.baseUrl;
    process.env.VAULT_TOKEN = handle.rootToken;

    console.log(`[vault-e2e] Vault testcontainer ready at ${handle.baseUrl}`);
  } catch (err) {
    console.error(`[vault-e2e] Failed to boot Vault testcontainer: ${(err as Error).message}`);
    console.error('[vault-e2e] Set KF_E2E_VAULT=skip to bypass on hosts without Docker.');
    throw err;
  }
}
