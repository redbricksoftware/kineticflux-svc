import { DataSource } from 'typeorm';
import { config as loadEnv } from 'dotenv';
import { ENTITIES } from './entities.js';
import { MIGRATIONS } from './migrations/index.js';
import { assertDbProductionConfig } from './db/dbStartupAssertions.js';

loadEnv();

// Fail closed: the migration CLI must not silently connect to localhost/postgres
// in production either (svc-W13/X1). No-op outside NODE_ENV=production.
assertDbProductionConfig();

export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'kineticflux',
  entities: [...ENTITIES],
  migrations: MIGRATIONS,
  migrationsTransactionMode: 'each',
  synchronize: false,
  logging: false,
});
