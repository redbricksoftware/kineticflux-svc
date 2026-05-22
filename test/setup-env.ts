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
// token-svc proxy module (svc/src/token-svc/) — see spec §5.1.
// Tests mock outbound calls with `nock` against TOKEN_SVC_BASE_URL, so the
// host string only needs to be a valid URL — it never hits a real service.
process.env.TOKEN_SVC_BASE_URL ??= 'http://token-svc.test';
process.env.TOKEN_SVC_ADMIN_KEY ??= 'admin-test-key-with-enough-entropy-for-prod-check';
process.env.TOKEN_SVC_USE_PER_ORG_KEYS ??= 'false';
process.env.TOKEN_SVC_TIMEOUT_MS ??= '10000';
// Pro-service webhook encryption key — 32-byte hex. In dev/CI, .env provides
// the real key; this fallback is only for isolated unit/e2e runs without .env.
process.env.PRO_SERVICE_WEBHOOK_KEY ??= 'a'.repeat(64);
// Isolate e2e tests from the local dev server by using a dedicated Redis stream
// namespace. Without this, a running dev svc instance would race the test
// consumer for events on the shared `kf:run-events` stream, causing events to be
// delivered to the wrong consumer and test assertions to time out.
process.env.RUN_EVENTS_STREAM_KEY ??= 'kf:run-events:e2e-test';
process.env.RUN_EVENTS_CONSUMER_GROUP ??= 'vertex-results-persistence:e2e-test';
process.env.RUN_EVENTS_DLQ_STREAM_KEY ??= 'kf:run-events:dlq:e2e-test';
// eval-svc proxy module (svc/src/eval-svc/) — tests mock outbound calls with nock.
process.env.EVAL_SVC_BASE_URL ??= 'http://eval-svc.test';
process.env.EVAL_INTERNAL_TOKEN ??= 'eval-internal-test-token-with-enough-entropy';
