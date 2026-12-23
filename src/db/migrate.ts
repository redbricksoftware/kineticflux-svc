import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { KFLogger } from '@kineticflux/logger';
import { AbstractLogger, type LogMessage } from 'typeorm';
import { AppDataSource } from '../data-source.js';
import { revertLastMigration, runMigrations } from './runMigrations.js';

/**
 * The migration step of a deployment: `npm run migration:run` from source,
 * `npm run migration:run:prod` from a build. With `revert`: `npm run migration:revert`.
 */
// As in main.ts: an error of the database can hold values of a row (svc-1015-10).
Logger.overrideLogger(new KFLogger({ service: 'svc' }));
const log = new Logger('Migrations');

/** TypeORM writes to the console, and the message of the database with it. The error itself is logged below. */
class MigrationLogger extends AbstractLogger {
  protected writeLog(_level: string, messages: LogMessage | string | number | Array<LogMessage | string | number>): void {
    for (const { message } of this.prepareLogMessages(messages)) log.log(String(message).replace(/ failed, error: .*/s, ' failed'));
  }
}
AppDataSource.setOptions({ logger: new MigrationLogger() });

try {
  await AppDataSource.initialize();
  if (process.argv[2] === 'revert') {
    log.log((await revertLastMigration(AppDataSource)) ? 'The last migration is undone.' : 'There is no migration to undo.');
  } else {
    const count = await runMigrations(AppDataSource);
    log.log(count === 0 ? 'The database is up to date.' : `${count} migration(s) have run.`);
  }
} catch (err) {
  log.error('Migrations failed. Those that finished are kept; run the command again when the cause is fixed.', { err });
  process.exitCode = 1;
} finally {
  if (AppDataSource.isInitialized) await AppDataSource.destroy();
}
