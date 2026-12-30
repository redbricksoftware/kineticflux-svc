// Unit test tier — fast, mock-based specs (`*.spec.ts`). No Postgres / Redis /
// Vault: anything that needs real infrastructure lives in the integration tier
// (`*.int-spec.ts`, jest-integration.cjs) so this run stays infra-free and is
// safe to gate on every push. Full-app e2e is test/jest-e2e.json.
const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  // `*.int-spec.ts` does not contain the `.spec.ts` substring this regex anchors
  // on, so integration specs are excluded here automatically — the same
  // mechanism that keeps the `*.e2e-spec.ts` tier out of the unit run.
  testRegex: '.*\\.spec\\.ts$',
  // Not the 5 s of jest: a machine of CI can be several times slower than ours.
  testTimeout: 30_000,
  setupFiles: [...base.setupFiles, '<rootDir>/../test/setup-unit-env.ts'],
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
};
