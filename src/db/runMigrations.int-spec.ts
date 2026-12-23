import { execFile } from 'node:child_process';
import { type DataSourceOptions, DataSource, type MigrationInterface, type QueryRunner } from 'typeorm';
import { AppDataSource } from '../data-source.js';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';
import { connectMigrated } from './assertMigrated.js';
import { revertLastMigration, runMigrations } from './runMigrations.js';

// Against a database of its own, with the connection settings of the real step.
const DATABASE = 'kineticflux_svc_migration_step_test';
type Up = (q: QueryRunner) => Promise<unknown>;

/** A migration class. The timestamp in the name gives the order. */
function migration(n: number, up: Up, transaction?: false): new () => MigrationInterface {
  return class {
    name = `Step${1700000000000 + n}`;
    transaction = transaction;
    up = async (q: QueryRunner): Promise<void> => void (await up(q));
    down = async (q: QueryRunner): Promise<void> => void (await q.query('UPDATE t SET n = n - 1'));
  };
}
const table = migration(1, (q) => q.query('CREATE TABLE t AS SELECT 0 AS n'));
const slowCount = migration(2, async (q) => {
  await q.query('UPDATE t SET n = n + 1');
  await q.query('SELECT pg_sleep(2)');
});

const open: DataSource[] = [];
async function connect(migrations: Array<new () => MigrationInterface> = [], more: object = {}): Promise<DataSource> {
  const dataSource = new DataSource({ ...AppDataSource.options, database: DATABASE, entities: [], migrations, ...more } as DataSourceOptions);
  open.push(await dataSource.initialize());
  return dataSource;
}
async function counted(db: DataSource): Promise<{ n: number; recorded: number }> {
  const [row] = await db.query<Array<{ n: number; recorded: number }>>('SELECT (SELECT n FROM t) AS n, (SELECT count(*)::int FROM migrations) AS recorded');
  return row;
}
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function onServer(...statements: string[]): Promise<void> {
  const admin = await new DataSource({ ...AppDataSource.options, database: 'postgres', entities: [], migrations: [] } as DataSourceOptions).initialize();
  try {
    for (const statement of statements) await admin.query(statement);
  } finally {
    await admin.destroy();
  }
}
beforeEach(() => onServer(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`, `CREATE DATABASE ${DATABASE}`));
afterEach(async () => {
  await Promise.all(open.splice(0).map((db) => db.destroy()));
});
afterAll(() => onServer(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`));

it('applies each migration once when two runs start together', async () => {
  const [a, b] = [await connect([table, slowCount]), await connect([table, slowCount])];
  const counts = await Promise.all([runMigrations(a), runMigrations(b)]);
  expect(counts.sort()).toEqual([0, 2]);
  expect(await counted(a)).toEqual({ n: 1, recorded: 2 });
  // The lock is free again, although both pools are still open.
  expect(await a.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).toEqual([]);
});

it('loses the migration under way together with its connection, so that a second run cannot double it', async () => {
  const [a, b, watch] = [await connect([table, slowCount]), await connect([table, slowCount]), await connect()];
  const first = runMigrations(a).catch((err: unknown) => err);
  await wait(1_000);
  await watch.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  await expect(runMigrations(b)).resolves.toBe(1);
  expect(await first).toBeInstanceOf(Error);
  expect(await counted(watch)).toEqual({ n: 1, recorded: 2 });
});

it('gives up a busy table, lets reads pass meanwhile, and tries again', async () => {
  const [db, watch] = [await connect([table, migration(2, (q) => q.query('ALTER TABLE t ADD COLUMN x int'))]), await connect()];
  const reader = watch.createQueryRunner();
  await runMigrations(await connect([table]));
  await reader.startTransaction();
  await reader.query('SELECT * FROM t');
  const run = runMigrations(db, 1_000);
  await wait(500);
  const started = Date.now();
  await watch.query('SELECT * FROM t'); // Waits behind the ALTER, until that gives up.
  expect(Date.now() - started).toBeLessThan(6_500);
  await reader.commitTransaction();
  await reader.release();
  await expect(run).resolves.toBe(1);
});

it('lets CREATE INDEX CONCURRENTLY wait longer than that', async () => {
  const index = migration(2, (q) => q.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS ix ON t (n)'), false);
  const [db, watch] = [await connect([table, index]), await connect()];
  await runMigrations(await connect([table]));
  const writer = watch.createQueryRunner();
  await writer.startTransaction();
  await writer.query('UPDATE t SET n = 5');
  const run = runMigrations(db);
  await wait(7_000);
  await writer.commitTransaction();
  await writer.release();
  await expect(run).resolves.toBe(1);
  expect(await watch.query('SELECT indisvalid FROM pg_index WHERE NOT indisvalid')).toEqual([]);
});

it('does not take the rest of a failed index build for a finished one', async () => {
  const twice = migration(2, (q) => q.query('INSERT INTO t VALUES (0)'));
  const index = migration(3, (q) => q.query('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq ON t (n)'), false);
  const db = await connect([table, twice, index]);
  await expect(runMigrations(db)).rejects.toThrow(/could not create unique index/);
  await db.query('DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t)');
  await expect(runMigrations(db)).rejects.toThrow(/Nothing has run.*uq.*DROP INDEX/);
  await db.query('DROP INDEX uq');
  await expect(runMigrations(db)).resolves.toBe(1);
});

it('does not record that build while a VACUUM hides what was left behind', async () => {
  const rows = migration(2, (q) => q.query('INSERT INTO t SELECT greatest(i, 1) FROM generate_series(0, 20000) i'));
  const index = migration(3, (q) => q.query('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Uq" ON t (n)'), false);
  const [db, watch] = [await connect([table, rows, index]), await connect()];
  await expect(runMigrations(db)).rejects.toThrow(/could not create unique index/);

  const cleaner = (await connect()).createQueryRunner();
  await cleaner.query('SET vacuum_cost_delay = 20');
  await cleaner.query('SET vacuum_cost_limit = 1');
  const vacuum = cleaner.query('VACUUM (DISABLE_PAGE_SKIPPING) t');
  const held = `SELECT 1 FROM pg_locks WHERE relation = 't'::regclass AND mode = 'ShareUpdateExclusiveLock' AND granted`;
  while ((await watch.query<unknown[]>(held)).length === 0) await wait(20);
  await expect(runMigrations(db)).rejects.toThrow(/^The index "Uq" on t is not usable/);
  await vacuum;
  await cleaner.release();
  expect(await watch.query('SELECT count(*)::int AS recorded FROM migrations')).toEqual([{ recorded: 2 }]);

  await watch.query('DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t WHERE n = 1)');
  await watch.query('DROP INDEX "Uq"');
  await expect(runMigrations(db)).resolves.toBe(1);
});

it('does not take an index of the same name on another table for the one it should build', async () => {
  const other = migration(2, (q) => q.query('CREATE TABLE other AS SELECT 0 AS n'));
  const taken = migration(3, (q) => q.query('CREATE INDEX ix ON other (n)'));
  const index = migration(4, (q) => q.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS ix ON public.t USING btree (n)'), false);
  await expect(runMigrations(await connect([table, other, taken, index]))).rejects.toThrow(/^The index ix on public\.t is not usable/);
});

it('is not stopped by an index that someone is building now, or by one of another schema', async () => {
  const [db, watch] = [await connect([table, migration(2, (q) => q.query('SELECT 1'))]), await connect()];
  await runMigrations(await connect([table]));
  await watch.query('CREATE SCHEMA other; CREATE TABLE other.t AS SELECT 0 AS n UNION ALL SELECT 0');
  await expect(watch.query('CREATE UNIQUE INDEX CONCURRENTLY uq ON other.t (n)')).rejects.toThrow();
  const writer = watch.createQueryRunner();
  await writer.startTransaction();
  await writer.query('UPDATE t SET n = 5');
  const build = (await connect()).query('SET lock_timeout = 0').then(() => open.at(-1)!.query('CREATE INDEX CONCURRENTLY ix ON t (n)'));
  await wait(500);
  expect(await watch.query(`SELECT 1 AS invalid FROM pg_index WHERE NOT indisvalid AND indrelid = 't'::regclass`)).toHaveLength(1);
  await expect(runMigrations(db)).resolves.toBe(1);
  await writer.commitTransaction();
  await writer.release();
  await build.catch(() => undefined);
});

it('does not repeat a migration that runs without a transaction', async () => {
  const half = migration(
    2,
    async (q) => {
      await q.query('UPDATE t SET n = n + 1');
      await q.query('/* not CONCURRENTLY */ ALTER TABLE t ADD COLUMN x int');
    },
    false,
  );
  const [db, watch] = [await connect([table, half]), await connect()];
  await runMigrations(await connect([table]));
  const reader = watch.createQueryRunner();
  await reader.startTransaction();
  await reader.query('SELECT * FROM t');
  await expect(runMigrations(db, 100)).rejects.toThrow(/lock timeout/);
  await reader.commitTransaction();
  await reader.release();
  expect(await counted(watch)).toEqual({ n: 1, recorded: 1 });
});

it('sets the limit again after an index build', async () => {
  const seen: unknown[] = [];
  const index = migration(
    2,
    async (q) => {
      await q.query('CREATE INDEX CONCURRENTLY ix ON t (n)');
      seen.push(await q.query('SHOW lock_timeout'));
    },
    false,
  );
  await runMigrations(await connect([table, index]));
  expect(seen).toEqual([[{ lock_timeout: '5s' }]]);
});

it('ends the command with an error code when it fails', async () => {
  await expect(migrateDatabase({ DB_NAME: `${DATABASE}_missing` })).rejects.toThrow();
  await expect(migrateDatabase({ DB_NAME: DATABASE })).resolves.toBeUndefined();
}, 120_000);

it('keeps what finished before a failure, and can undo the last one', async () => {
  let broken = true;
  const db = await connect([table, migration(2, (q) => (broken ? q.query('SELECT 1/0') : q.query('UPDATE t SET n = n + 1')))]);
  await expect(runMigrations(db)).rejects.toThrow(/division by zero/);
  expect(await counted(db)).toEqual({ n: 0, recorded: 1 });
  broken = false;
  await expect(runMigrations(db)).resolves.toBe(1);
  await expect(revertLastMigration(await connect())).rejects.toThrow(/was found in the source code/);
  await expect(revertLastMigration(db)).resolves.toBe(true);
  expect(await counted(db)).toEqual({ n: 0, recorded: 1 });
});

it('lets svc connect only when the migrations of this build have run', async () => {
  const options = { ...AppDataSource.options, database: DATABASE, extra: { application_name: 'refused' } } as DataSourceOptions;
  await expect(connectMigrated(options)).rejects.toThrow(/lacks \d+ migration/);
  const watch = await connect();
  await wait(200);
  expect(await watch.query(`SELECT pid FROM pg_stat_activity WHERE application_name = 'refused'`)).toEqual([]);
  expect(await watch.query(`SELECT to_regclass('migrations') AS found`)).toEqual([{ found: null }]);

  await runMigrations(await connect([], { migrations: AppDataSource.options.migrations }));
  const connected = await connectMigrated(options);
  open.push(connected);
  expect(connected.isInitialized).toBe(true);
});

it('the command logs why a migration failed, without the value in the message of the database (svc-1015-10)', async () => {
  const db = await connect();
  await db.query(`CREATE FUNCTION refuse() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'invalid input syntax for type uuid: "HIDE-1"' USING ERRCODE = '22P02', DETAIL = 'HIDE-2'; END $$`);
  await db.query(`CREATE EVENT TRIGGER refuse ON ddl_command_start WHEN TAG IN ('CREATE TYPE') EXECUTE FUNCTION refuse()`);
  const env = { ...process.env, DB_NAME: DATABASE, NODE_OPTIONS: '' };
  const { code, output } = await new Promise<{ code: unknown; output: string }>((resolve) =>
    execFile(process.execPath, ['--import', '@swc-node/register/esm-register', 'src/db/migrate.ts'], { env }, (err, stdout, stderr) => resolve({ code: err?.code, output: stdout + stderr })),
  );
  expect(code).toBe(1);
  expect(output).toContain('Migrations failed');
  expect(output).toContain('22P02');
  expect(output).not.toContain('HIDE');
}, 60_000);
