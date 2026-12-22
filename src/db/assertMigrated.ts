import type { DataSource } from 'typeorm';

/**
 * Refuses a database that has not had every migration of this build. Migrations
 * are a deployment step of their own (`npm run migration:run:prod`); an instance
 * never runs them, so that several can start at once and a slow one is not killed
 * by a start-up probe.
 *
 * Only reads. A database that is AHEAD of this build is fine: that is the old
 * version during a deployment.
 */
export async function assertMigrated(dataSource: DataSource): Promise<void> {
  const [found] = await dataSource.query<Array<{ found: string | null }>>(`SELECT to_regclass('migrations') AS found`);
  const rows = found?.found ? await dataSource.query<Array<{ name: string }>>('SELECT name FROM migrations') : [];
  const done = new Set(rows.map((row) => row.name));
  const pending = dataSource.migrations.map((m) => m.name ?? m.constructor.name).filter((name) => !done.has(name));
  if (pending.length > 0) {
    throw new Error(`${pending.length} database migration(s) have not run, the first is ${pending[0]}. ` + 'Run `npm run migration:run` (from source) or `npm run migration:run:prod` (from a build) before starting svc.');
  }
}
