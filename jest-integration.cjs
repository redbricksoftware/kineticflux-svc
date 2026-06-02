// Integration test tier — specs that need real infrastructure (`*.int-spec.ts`):
//   - flowRunVertexResult.events / .upsertWithCost: testcontainers-provisioned
//     Postgres (needs Docker; self-contained, ignores DB_* env).
//   - runs-data-model.smoke / runs-module-wiring.smoke: connect to / boot the
//     full AppModule against a configured + migrated Postgres (+ Redis).
//
// Run via `npm run test:int`, which sets NODE_ENV=test + the *_test DB and (via
// the `pretest:int` hook) builds the test/helpers fixtures the Vault global-setup
// imports. Kept out of the unit gate (jest.config.cjs) so `npm test` stays
// infra-free and fast.
const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  // Mirror the e2e tier's env scaffolding (test/jest-e2e.json) so the two
  // *.smoke.int-spec.ts AppModule-boot smokes get the provisioning the full app
  // needs at construction:
  //   - dotenv/config loads .env locally (no-op in CI, where the workflow env
  //     supplies the DB connection);
  //   - setup-env-vars.ts applies the safe `??=` defaults (TOKEN_SVC / EVAL_SVC /
  //     JWT / PRO_SERVICE_WEBHOOK_KEY / cloud-credential-probe suppressors /
  //     RUN_EVENTS stream keys) and imports assertTestDb (backstops the real-DB
  //     target). These run as setupFiles in the worker, where moduleNameMapper
  //     rewrites the `./helpers/foo.js` specifiers onto the `.ts` sources.
  // NB: this loads setup-env-VARS, NOT the e2e tier's setup-env — the latter also
  // installs nock IMDS interceptors, and nock patching `http` corrupts
  // testcontainers' dockerode image-pull stream (write EPIPE) for the two
  // GenericContainer specs. The int tier never calls disableNetConnect, so it has
  // no use for those suppressors. Non-overriding (`??=` + dotenv's no-clobber),
  // so the npm script's inline DB_NAME=kineticflux_svc_test still wins.
  setupFiles: ['dotenv/config', ...base.setupFiles, '<rootDir>/../test/setup-env-vars.ts'],
  // The AppModule-boot smokes init the full app, whose VaultPolicyProvisioner
  // writes an ACL policy on OnApplicationBootstrap and THROWS if Vault is
  // unreachable (NOT gated by NODE_ENV — see vaultPolicyProvisioner.service).
  // Bring up the same Vault testcontainer the e2e tier uses; global-setup-vault
  // publishes VAULT_ADDR/VAULT_TOKEN onto process.env, inherited by the forked
  // workers. (Set KF_E2E_VAULT=skip to bypass on a host without Docker.)
  //
  // NB: globalSetup runs in jest's MAIN process, where moduleNameMapper does NOT
  // apply, so global-setup-vault's `import './helpers/vaultTestcontainer.js'`
  // must resolve to a real built `.js` — which the `pretest:int` hook produces
  // (same fixture build the e2e tier runs via pretest:e2e). Docker is already
  // required here — the two testcontainer-Postgres specs need it.
  globalSetup: '<rootDir>/../test/global-setup-vault.ts',
  globalTeardown: '<rootDir>/../test/global-teardown-vault.ts',
  testRegex: '.*\\.int-spec\\.ts$',
  testTimeout: 120000, // testcontainers Postgres boot + AppModule boot are slow
  maxWorkers: 1, // shared configured DB + sequential container boots
  forceExit: true, // mirror jest-e2e.json — don't let lingering handles hang the run
};
