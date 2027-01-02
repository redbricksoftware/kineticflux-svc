import { DataSource } from 'typeorm';
import { config as loadEnv } from 'dotenv';
import { ENTITIES } from './entities.js';
import { MIGRATIONS } from './migrations/index.js';
import { assertDbProductionConfig } from './db/dbStartupAssertions.js';
import { buildPgConnection } from './shared/config/dbConnection.js';

loadEnv({ quiet: true });

// Fail closed: the migration CLI must not silently connect to localhost/postgres
// in production either (svc-W13/X1). No-op outside NODE_ENV=production.
assertDbProductionConfig();

/**
 * For db/migrate.ts, which is the only thing that runs migrations, and for the
 * TypeORM command line.
 *
 * No `statement_timeout`, because an index or a backfill may take long. But a
 * migration gives up a table lock after a few seconds: while it waits for one,
 * every other query on that table waits behind it.
 */
export const AppDataSource = new DataSource({
  type: 'postgres',
  ...buildPgConnection('primary'),
  entities: [...ENTITIES],
  migrations: MIGRATIONS,
  // 'each' wraps every migration in its own transaction unless the migration
  // explicitly sets `transaction = false` (e.g. ALTER TYPE … ADD VALUE which
  // must commit before subsequent statements can reference the new enum value).
  // TypeORM's default 'all' mode rejects any migration that overrides this.
  migrationsTransactionMode: 'each',
  synchronize: false,
  extra: {
    // The keepalives notice a connection that was lost without a word, on both sides:
    // the server would otherwise hold its lock, and the next run wait, for hours.
    options: '-c lock_timeout=5s -c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3',
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  },
  logging: false,
});
