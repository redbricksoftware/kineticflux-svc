// Contract tests with the token service: `*.contract-spec.ts` run against the real public
// service, which test/token-svc-contract/globalSetup.mjs starts with its own Postgres and
// Redis. Needs Docker and TOKEN_SVC_DIR, see test/token-svc-contract/README.md.
const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  roots: ['<rootDir>/../test/token-svc-contract'],
  testRegex: '.*\\.contract-spec\\.ts$',
  globalSetup: '<rootDir>/../test/token-svc-contract/globalSetup.mjs',
  globalTeardown: '<rootDir>/../test/token-svc-contract/globalTeardown.mjs',
  setupFiles: [...base.setupFiles, '<rootDir>/../test/setup-unit-env.ts'],
  testTimeout: 120000,
  maxWorkers: 1,
  forceExit: true,
};
