// Unit-test config — native ESM via ts-jest (mirrors runner/eval-svc/token-svc).
// Requires NODE_OPTIONS=--experimental-vm-modules (set in package.json scripts);
// jest 30 + ts-jest default-esm throws "Cannot use import statement outside a
// module" without it.
const path = require('node:path');

// uuid@14 is ESM-only with an `exports` map and NO `main`/root `index.js`, and it
// is NOT hoisted to svc's top-level node_modules (many svc deps pin conflicting
// uuid majors, so uuid@14 stays nested under @kineticflux/shared-dto, which is the
// only consumer that needs it). jest-resolve can't traverse to a nested,
// exports-only package the way Node's resolver can, so a spec that loads
// shared-dto's `dist/shared/uuid.js` (`export { v7 } from 'uuid'`) dies with
// `Cannot find module 'uuid'`. Resolve it exactly the way Node does — from
// shared-dto's own directory, so this survives a future hoist — and map the bare
// specifier explicitly. (runner/eval-svc don't need this only because uuid IS
// hoisted to their top level.)
const uuidEntry = require.resolve('uuid', {
  paths: [path.join(__dirname, 'node_modules/@kineticflux/shared-dto/dist/shared')],
});

module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  moduleNameMapper: { '^uuid$': uuidEntry, '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/../tsconfig.test.json' }],
  },
  // Several runtime deps ship untranspiled ESM/TS that must go through ts-jest.
  transformIgnorePatterns: [
    'node_modules/(?!(@kineticflux/runner|@mistralai/mistralai|@octokit|universal-user-agent|universal-github-app-jwt|before-after-hook))',
  ],
  setupFiles: ['reflect-metadata'],
  setupFilesAfterEnv: ['<rootDir>/../test-support/jest-esm-globals.ts'],
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
};
