// Integration test tier — specs that need real infrastructure (`*.int-spec.ts`):
//   - flowRunVertexResult.events / .upsertWithCost: testcontainers-provisioned
//     Postgres (needs Docker; self-contained, ignores DB_* env).
//   - runs-data-model.smoke / runs-module-wiring.smoke: connect to / boot the
//     full AppModule against a configured + migrated Postgres (+ Redis).
//
// Run via `npm run test:int`, which sets NODE_ENV=test and points DB_NAME /
// DB_READ_NAME at the test database. Kept out of the unit gate (jest.config.cjs)
// so `npm test` stays infra-free and fast.
const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  // Backstop the real-DB target: defaults an unset DB_NAME to the test DB and
  // throws on any non-*_test DB. Guards a direct `jest --config jest-integration.cjs`
  // that bypasses `npm run test:int` (which injects DB_NAME=kineticflux_svc_test).
  setupFiles: [...base.setupFiles, '<rootDir>/../test/helpers/assertTestDb.ts'],
  testRegex: '.*\\.int-spec\\.ts$',
  testTimeout: 120000, // testcontainers Postgres boot + AppModule boot are slow
  maxWorkers: 1, // shared configured DB + sequential container boots
  forceExit: true, // mirror jest-e2e.json — don't let lingering handles hang the run
};
