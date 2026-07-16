// Test-DB safety net for the real-Postgres test tiers (e2e + integration).
//
// Both tiers connect to a REAL Postgres and run `migrationsRun` + truncate
// between specs. The `npm run test:e2e` / `npm run test:int` scripts inject
// `DB_NAME=kineticflux_svc_test` (which survives a later `dotenv/config` load,
// since dotenv never overrides an already-set var). But invoking jest directly
// — `jest --config test/jest-e2e.json` / `--config jest-integration.cjs` —
// bypasses those scripts: e2e then falls through to `.env`'s dev
// `DB_NAME=kineticflux` and the integration tier falls through to
// app.module.ts's `kineticflux` default. Either would wipe/migrate the dev DB.
//
// This guard runs as a jest `setupFiles` entry (e2e loads it via setup-env.ts;
// the integration config lists it directly). It defaults an unset DB_NAME to
// the test DB and refuses outright to run against any database whose name does
// not end in `_test`. The infra-free unit tier (jest.config.cjs) does not load
// this file and is unaffected.
const dbName = (process.env.DB_NAME ??= 'kineticflux_svc_test');
process.env.DB_READ_NAME ??= dbName;
process.env.NODE_ENV ??= 'test';

// Accept the base `*_test` name AND the per-worker `*_test_wN` suffix that
// setup-env-vars.ts appends for parallel e2e (TRTO Task C). This guard runs
// BEFORE the suffix is applied in the normal path, but stays robust to a direct
// `jest --config …` that inherits an already-suffixed DB_NAME.
if (!/_test(_w\d+)?$/.test(dbName)) {
  throw new Error(`[assertTestDb] Refusing to run real-DB tests against non-test database "${dbName}" ` + `(would migrate/wipe its data). Run via "npm run test:e2e" / "npm run test:int", ` + `or set DB_NAME to a *_test (or *_test_wN) database.`);
}
