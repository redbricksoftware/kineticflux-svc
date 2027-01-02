import type { DataSource } from 'typeorm';
import { AppDataSource } from '../data-source.js';
import { complain, say } from './terminal.js';

/**
 * `node dist/install/prepareDatabase.js`, after the migrations: the database users of the other services, each with
 * the password that is in its settings. Running it again changes nothing but a password that no longer fits.
 */

/**
 * One container runs flows and looks after lost runs (deploy/simple), or each does one of the two (deploy/full).
 * Going from one to the other takes the right away that is no longer needed.
 */
async function runnerLogins(db: DataSource, reaperHasItsOwn: boolean): Promise<void> {
  await login(db, 'kf_runner_login', required('RUNNER_DB_PASSWORD'));
  await db.query('GRANT kf_runner TO kf_runner_login');
  if (!reaperHasItsOwn) {
    await db.query('GRANT kf_reaper TO kf_runner_login');
    return;
  }
  await db.query('REVOKE kf_reaper FROM kf_runner_login');
  await login(db, 'kf_reaper_login', required('REAPER_DB_PASSWORD'));
  await db.query('GRANT kf_reaper TO kf_reaper_login');
}

/** A database for a service that brings its own migrations. Without an owner it is ours. */
async function database(db: DataSource, name: string, owner?: string): Promise<void> {
  const found: unknown[] = await db.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (found.length === 0) await db.query(`CREATE DATABASE "${name}"${owner ? ` OWNER "${owner}"` : ''}`);
}

async function login(db: DataSource, name: string, password: string): Promise<void> {
  // Neither statement takes parameters, so the database itself puts the name and the password in quotes.
  const found: unknown[] = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
  const [{ sql }] = await db.query<Array<{ sql: string }>>(`SELECT format('${found.length > 0 ? 'ALTER' : 'CREATE'} ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql`, [name, password]);
  await db.query(sql);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

try {
  await AppDataSource.initialize();
  const full = process.argv.includes('--full');
  await runnerLogins(AppDataSource, full);
  if (full) {
    // token-svc does not own its tables: its rules for who sees which rows do not count for an owner.
    await login(AppDataSource, 'token_svc_app', required('TOKEN_SVC_DB_PASSWORD'));
    await database(AppDataSource, 'token_svc');
    await login(AppDataSource, 'eval_svc', required('EVAL_DB_PASSWORD'));
    await database(AppDataSource, 'kineticflux_eval', 'eval_svc');
  }
  say('The database users are ready.');
} catch (err) {
  // Without the statement, which holds a password.
  complain(`The database users could not be made: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
