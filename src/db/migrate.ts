import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { AppDataSource } from '../data-source.js';
import { revertLastMigration, runMigrations } from './runMigrations.js';

/**
 * The migration step of a deployment: `npm run migration:run` from source,
 * `npm run migration:run:prod` from a build. With `revert`: `npm run migration:revert`.
 */
const log = new Logger('Migrations');

try {
  await AppDataSource.initialize();
  if (process.argv[2] === 'revert') {
    log.log((await revertLastMigration(AppDataSource)) ? 'The last migration is undone.' : 'There is no migration to undo.');
  } else {
    const count = await runMigrations(AppDataSource);
    log.log(count === 0 ? 'The database is up to date.' : `${count} migration(s) have run.`);
  }
} catch (err) {
  log.error('Migrations failed. Those that finished are kept; run the command again when the cause is fixed.', err instanceof Error ? err.stack : err);
  process.exitCode = 1;
} finally {
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
