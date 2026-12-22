import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { type DataSource, MigrationExecutor, type QueryRunner } from 'typeorm';

/** Any number that nothing else in svc uses as an advisory lock key. */
const MIGRATION_LOCK_KEY = 5_318_008_001;
/** Tries for a migration that gets no table lock, see `lock_timeout` in data-source.ts. */
const LOCK_ATTEMPTS = 6;
const LOCK_PAUSE_MS = 5_000;

const log = new Logger('Migrations');

/**
 * Runs what is pending, and returns how many that were. It can run while the
 * previous version of svc serves traffic, and more than once at a time.
 *
 * Everything uses ONE connection, the one that holds the advisory lock. When it is
 * lost, the migration under way is lost with it, and a second run cannot start
 * beside it.
 */
export async function runMigrations(dataSource: DataSource, lockPauseMs = LOCK_PAUSE_MS): Promise<number> {
  return withLock(dataSource, async (executor, queryRunner) => {
    const pending = (await executor.getPendingMigrations()).length;
    if (pending === 0) return 0;
    await assertIndexesValid(queryRunner);
    for (let attempt = 1; ; attempt++) {
      try {
        await executor.executePendingMigrations();
        return pending;
      } catch (err) {
        if ((err as { code?: string }).code !== '55P03' || attempt >= LOCK_ATTEMPTS) throw err;
        // Without a transaction, what it had already done would be done again.
        const [failed] = await executor.getPendingMigrations();
        if (failed?.instance?.transaction === false) throw err;
        log.warn(`A table is in use (${(err as Error).message}). Trying again in ${lockPauseMs / 1000} s.`);
        await sleep(lockPauseMs);
      }
    }
  });
}

/** Undoes the last migration, and says whether there was one. For development. */
export async function revertLastMigration(dataSource: DataSource): Promise<boolean> {
  return withLock(dataSource, async (executor) => {
    if ((await executor.getExecutedMigrations()).length === 0) return false;
    await executor.undoLastMigration();
    return true;
  });
}

async function withLock<T>(dataSource: DataSource, work: (executor: MigrationExecutor, queryRunner: QueryRunner) => Promise<T>): Promise<T> {
  const queryRunner = dataSource.createQueryRunner();
  try {
    await waitForTurn(queryRunner);
    letIndexBuildsWait(queryRunner);
    const executor = new MigrationExecutor(dataSource, queryRunner);
    executor.transaction = 'each';
    return await work(executor, queryRunner);
  } finally {
    // The pool would keep the connection, and with it the lock.
    if (!queryRunner.isReleased) await queryRunner.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await queryRunner.release();
  }
}

/**
 * A second run asks for the lock again and again, and then finds nothing left to
 * do. It must not wait inside Postgres: CREATE INDEX CONCURRENTLY of the first run
 * waits for every query that is under way, so the two would block each other.
 */
async function waitForTurn(queryRunner: QueryRunner): Promise<void> {
  for (let told = false; ; told = true) {
    const [row] = (await queryRunner.query('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_KEY])) as Array<{ locked: boolean }>;
    if (row.locked) return;
    if (!told) log.log('Another run is migrating this database. Waiting for it to end.');
    await sleep(1_000);
  }
}

const INDEX_WORK = /^\s*(CREATE|DROP|REINDEX)\b.*\bCONCURRENTLY\b/is;
const COMMENTS = /\/\*.*?\*\/|--[^\n]*/gs;

/**
 * CREATE INDEX CONCURRENTLY and its like get no `lock_timeout`: they hold up nobody
 * while they wait, and one that is cut short leaves an invalid index behind.
 */
function letIndexBuildsWait(queryRunner: QueryRunner): void {
  const query = queryRunner.query.bind(queryRunner) as (...args: unknown[]) => Promise<unknown>;
  const patient = async (...args: unknown[]): Promise<unknown> => {
    if (queryRunner.isTransactionActive || !INDEX_WORK.test(String(args[0]).replace(COMMENTS, ''))) return query(...args);
    await query('SET lock_timeout = 0');
    try {
      return await query(...args);
    } finally {
      await query('RESET lock_timeout').catch(() => undefined);
    }
  };
  queryRunner.query = patient as QueryRunner['query'];
}

/**
 * Finds what an index build that failed has left behind. Before anything runs: the
 * migration that builds it has IF NOT EXISTS, would take it for a finished one and
 * be recorded.
 *
 * Not one that someone is building or dropping right now. That holds this lock on the
 * table, and pg_stat_progress_create_index hides the work of other users.
 */
async function assertIndexesValid(queryRunner: QueryRunner): Promise<void> {
  const rows = (await queryRunner.query(`
    SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE NOT i.indisvalid AND c.relkind = 'i' AND c.relnamespace = current_schema()::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_locks l
        WHERE l.relation = i.indrelid AND l.mode = 'ShareUpdateExclusiveLock' AND l.granted AND l.pid <> pg_backend_pid()
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()))`)) as Array<{ name: string }>;
  if (rows.length > 0) {
    throw new Error(
      `Nothing has run, because the build of these indexes failed earlier: ${rows.map((r) => r.name).join(', ')}. Fix the cause (a unique index needs unique rows) and remove each one with DROP INDEX CONCURRENTLY. If its migration is recorded as done, or it is not from a migration, build it again yourself.`,
    );
  }
}
