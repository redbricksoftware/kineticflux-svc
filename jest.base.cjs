// Shared jest config for the two src-resident test tiers:
//   - unit        → jest.config.cjs       (`*.spec.ts`, mock-based, no infra)
//   - integration → jest-integration.cjs  (`*.int-spec.ts`, real DB/Redis)
// Full-app e2e has its own config at test/jest-e2e.json.
//
// Native ESM via ts-jest; every consumer script sets
// NODE_OPTIONS=--experimental-vm-modules (jest 30 + ts-jest default-esm throws
// "Cannot use import statement outside a module" without it).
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

/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: '<rootDir>/../test-support/jest-environment.cjs',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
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
  // Recycle a worker once its heap passes 1GB. The full suite (340+ files, each
  // loading Nest/TypeORM/shared-dto under the ESM VM) accumulates heap across the
  // files a worker runs; on a 4-core CI runner (~3 workers, ~113 files each) one
  // worker climbed to Node's ~2GB old-space cap and OOM-crashed (exit 134) even
  // though it passed locally on a higher-core box. Recycling well below the cap
  // bounds per-worker memory regardless of suite size or core count. (Heap-based,
  // so it catches this V8-heap OOM; it would NOT catch pure-RSS bloat — see the
  // googleapis subpath-import note.)
  workerIdleMemoryLimit: '1024MB',
};
