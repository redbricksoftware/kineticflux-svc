import 'reflect-metadata';
import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import type { QueryRunner } from 'typeorm';
import { AppDataSource } from '../data-source.js';

/**
 * The migration step of a deployment: `npm run migration:run` from source,
 * `npm run migration:run:prod` from a build. It can run while the previous
 * version serves traffic, and more than once at a time.
 */

const log = new Logger('Migrations');

/** Any number that nothing else in svc uses as an advisory lock key. */
const MIGRATION_LOCK_KEY = 5_318_008_001;
/** Tries for a migration that gets no table lock, see `lock_timeout` in data-source.ts. */
const LOCK_ATTEMPTS = 6;
const LOCK_PAUSE_MS = 5_000;

/**
 * The lock is held by this connection until the end. A second run asks for it
 * again and again, and then finds nothing left to do. It must not wait inside
 * Postgres: CREATE INDEX CONCURRENTLY of the first run waits for every query that
 * is under way, so the two would block each other.
 */
async function waitForTurn(guard: QueryRunner): Promise<void> {
  for (let told = false; ; told = true) {
    const [row] = (await guard.query('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_KEY])) as Array<{ locked: boolean }>;
    if (row.locked) return;
    if (!told) log.log('Another run is migrating this database. Waiting for it to end.');
    await sleep(1_000);
  }
}

/**
 * Migrations outside a transaction get no `lock_timeout`. They are there for CREATE
 * INDEX CONCURRENTLY and ALTER TYPE, which hold up nobody while they wait, and an
 * index build that is cut short leaves an invalid index behind, which the next try
 * would take for a finished one (IF NOT EXISTS).
 */
function letConcurrentWorkWait(): void {
  for (const migration of AppDataSource.migrations) {
    if (migration.transaction !== false) continue;
    const up = migration.up.bind(migration);
    migration.up = async (queryRunner) => {
      await queryRunner.query('SET lock_timeout = 0');
      try {
        await up(queryRunner);
      } finally {
        await queryRunner.query('RESET lock_timeout');
      }
    };
  }
}

/** Finds what a build that was killed has left behind. */
async function assertIndexesValid(guard: QueryRunner): Promise<void> {
  const rows = (await guard.query(`SELECT c.oid::regclass::text AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid AND c.relkind = 'i'`)) as Array<{ name: string }>;
  if (rows.length > 0) {
    throw new Error(`These indexes are not valid, because their build was interrupted: ${rows.map((r) => r.name).join(', ')}. Run REINDEX INDEX CONCURRENTLY for each of them.`);
  }
}

async function runPending(attempt = 1): Promise<number> {
  try {
    return (await AppDataSource.runMigrations({ transaction: 'each' })).length;
  } catch (err) {
    if ((err as { code?: string }).code !== '55P03' || attempt >= LOCK_ATTEMPTS) throw err;
    log.warn(`A table is in use (${(err as Error).message}). Trying again in ${LOCK_PAUSE_MS / 1000} s.`);
    await sleep(LOCK_PAUSE_MS);
    return runPending(attempt + 1);
  }
}

try {
  await AppDataSource.initialize();
  letConcurrentWorkWait();
  const guard = AppDataSource.createQueryRunner();
  await waitForTurn(guard);
  const count = await runPending();
  await assertIndexesValid(guard);
  log.log(count === 0 ? 'The database is up to date.' : `${count} migration(s) have run.`);
} catch (err) {
  log.error('Migrations failed. Those that finished are kept; run the command again when the cause is fixed.', err instanceof Error ? err.stack : err);
  process.exitCode = 1;
} finally {
  // Ends every connection, which releases the lock.
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
