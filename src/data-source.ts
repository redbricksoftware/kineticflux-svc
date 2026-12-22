import { DataSource } from 'typeorm';
import { config as loadEnv } from 'dotenv';
import { ENTITIES } from './entities.js';
import { MIGRATIONS } from './migrations/index.js';
import { assertDbProductionConfig } from './db/dbStartupAssertions.js';
import { buildPgConnection } from './shared/config/dbConnection.js';

loadEnv();

// Fail closed: the migration CLI must not silently connect to localhost/postgres
// in production either (svc-W13/X1). No-op outside NODE_ENV=production.
assertDbProductionConfig();

/**
 * For the TypeORM command line, which is the only thing that runs migrations.
 * It has no `statement_timeout`: a migration that may wait for a lock on a busy
 * table sets its own `lock_timeout`.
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
  logging: false,
});
