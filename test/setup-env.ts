// Runs ONCE per test file, BEFORE any import in the test file resolves.
// This is the only place to set env vars early enough for app.module.ts's
// `process.env.DB_HOST ?? 'localhost'` reads (which happen at decorator
// evaluation time, i.e. at import time).
// Force migrations-only mode for e2e regardless of what .env sets. With
// RUN_LEVEL=LOCAL the App's TypeOrmModule turns on `synchronize: true`, which
// makes TypeORM attempt to drop legacy `_old` enum types left from prior
// rename/recreate migrations and trips on dependency errors. Tests assume
// the dev DB is already at latest migration.
process.env.RUN_LEVEL = 'PROD';
process.env.JWT_ACCESS_SECRET ??= 'e2e-access-secret-with-enough-entropy-for-prod-check';
process.env.JWT_REFRESH_SECRET ??= 'e2e-refresh-secret-with-enough-entropy-for-prod-check';
process.env.REDIS_URL ??= 'redis://localhost:6379';
// DB_HOST/DB_PORT/etc. all default to localhost/5432/postgres in app.module.ts —
// matches the local dev DB the pre-flight requires running.
