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
  // Mirror the e2e tier's env scaffolding (test/jest-e2e.json) so the two
  // *.smoke.int-spec.ts AppModule-boot smokes get the same provisioning the full
  // app needs at construction time:
  //   - dotenv/config loads .env locally (no-op in CI, where the workflow env
  //     supplies the DB connection);
  //   - setup-env.ts applies the safe `??=` defaults (TOKEN_SVC / EVAL_SVC / JWT /
  //     PRO_SERVICE_WEBHOOK_KEY / cloud-credential-probe suppressors / RUN_EVENTS
  //     stream keys) and imports assertTestDb, which backstops the real-DB target
  //     (defaults an unset DB_NAME to *_test and throws on a non-*_test DB —
  //     guards a direct `jest --config` that bypasses the npm script).
  // Non-overriding by construction (`??=` + dotenv's no-clobber), so the npm
  // script's inline DB_NAME=kineticflux_svc_test still wins.
  setupFiles: ['dotenv/config', ...base.setupFiles, '<rootDir>/../test/setup-env.ts'],
  // The AppModule-boot smokes init the full app, whose VaultPolicyProvisioner
  // writes an ACL policy on OnApplicationBootstrap and THROWS if Vault is
  // unreachable (it is NOT gated by NODE_ENV — see vaultPolicyProvisioner.service).
  // Bring up the same Vault testcontainer the e2e tier uses; global-setup-vault
  // publishes VAULT_ADDR/VAULT_TOKEN onto process.env, which the forked workers
  // inherit. (Set KF_E2E_VAULT=skip to bypass on a host without Docker.) Docker is
  // already required for this tier — the two testcontainer-Postgres specs need it.
  globalSetup: '<rootDir>/../test/global-setup-vault.ts',
  globalTeardown: '<rootDir>/../test/global-teardown-vault.ts',
  testRegex: '.*\\.int-spec\\.ts$',
  testTimeout: 120000, // testcontainers Postgres boot + AppModule boot are slow
  maxWorkers: 1, // shared configured DB + sequential container boots
  forceExit: true, // mirror jest-e2e.json — don't let lingering handles hang the run
};
