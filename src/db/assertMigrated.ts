import { ConsoleLogger } from '@nestjs/common';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { MIGRATIONS } from '../migrations/index.js';

/** The names under which TypeORM records the migrations of this build. */
export const MIGRATION_NAMES: readonly string[] = MIGRATIONS.map((M) => (new M() as { name?: string }).name ?? M.name);

/**
 * Refuses a database that has not had every migration of this build. Migrations
 * are a deployment step of their own (db/migrate.ts); an instance never runs
 * them, so that several can start at once and a slow one is not killed by a
 * start-up probe.
 *
 * Only reads. A database that is AHEAD of this build is fine: that is the
 * previous version during a deployment, or after a rollback.
 */
export async function assertMigrated(dataSource: Pick<DataSource, 'query'>, names = MIGRATION_NAMES, where = 'The database'): Promise<void> {
  const [table] = await dataSource.query<Array<{ found: string | null }>>(`SELECT to_regclass('migrations') AS found`);
  const rows = table?.found ? await dataSource.query<Array<{ name: string }>>('SELECT name FROM migrations') : [];
  const done = new Set(rows.map((row) => row.name));
  const pending = names.filter((name) => !done.has(name));
  if (pending.length > 0) {
    const unseen = pending.length === names.length ? ' (or the database user cannot see them: check its rights on the schema and its search_path)' : '';
    throw new Error(
      `${where} lacks ${pending.length} migration(s)${unseen}, the first is ${pending[0]}. Run \`npm run migration:run:prod\` (from a build) or \`npm run migration:run\` (from source), then start svc again. See "Database migrations" in the README.`,
    );
  }
}

let told = false;

/**
 * Connects for TypeOrmModule, before any module can write (seeds run in
 * onModuleInit). Nest tries again for half a minute when this fails, which also
 * gives a read replica the time to catch up with the migration step.
 */
export async function connectMigrated(options?: DataSourceOptions): Promise<DataSource> {
  const dataSource = await new DataSource(options!).initialize();
  try {
    const { name, database } = dataSource.options as { name?: string; database?: string };
    const behind = name === 'read' ? ' (the read replica; when the primary is up to date, it only has to catch up)' : '';
    await assertMigrated(dataSource, MIGRATION_NAMES, `Database "${database}"${behind}`);
  } catch (err) {
    await dataSource.destroy();
    // At once: main.ts holds back every log line until the start has succeeded or
    // failed, and a start-up probe may end the process before that.
    if (!told) new ConsoleLogger('Database').error((err as Error).message);
    told = true;
    throw err;
  }
  return dataSource;
}
