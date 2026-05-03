// Runs ONCE per test file, BEFORE any import in the test file resolves.
// This is the only place to set env vars early enough for app.module.ts's
// `process.env.DB_HOST ?? 'localhost'` reads (which happen at decorator
// evaluation time, i.e. at import time).
process.env.RUN_LEVEL ??= 'PROD'; // default: synchronize off, migrationsRun on. Local DB already at latest migration → no-op.
process.env.JWT_ACCESS_SECRET ??= 'e2e-access-secret';
process.env.JWT_REFRESH_SECRET ??= 'e2e-refresh-secret';
// auth.module.ts reads ACCESS_TOKEN_SECRET (not JWT_ACCESS_SECRET) via ConfigService
process.env.ACCESS_TOKEN_SECRET ??= process.env.JWT_ACCESS_SECRET;
process.env.REFRESH_TOKEN_SECRET ??= process.env.JWT_REFRESH_SECRET;
process.env.REDIS_URL ??= 'redis://localhost:6379';
// DB_HOST/DB_PORT/etc. all default to localhost/5432/postgres in app.module.ts —
// matches the local dev DB the pre-flight requires running.
