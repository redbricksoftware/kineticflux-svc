// CHAOS tier — infra-failure smoke tests (`test/chaos/*.chaos-spec.ts`).
//
// Deliberately NOT part of `npm test` (the fast, infra-free unit gate) and not
// part of the e2e/int tiers either: every spec here boots the full AppModule
// against containers it starts itself, then takes a dependency DOWN mid-run.
// That is slow (container boots + svc's whole migration chain per spec file) and
// it is Docker-dependent, so it gets its own invocation: `npm run test:chaos`.
//
// Ordinary tiers assert what svc does when everything works. This one asserts
// what it does when Postgres, Redis or Vault does not — the RES-SVC-1..7
// behaviors from meta/docs/resilience-audit/2026-08-18-svc.md. See
// test/chaos/README.md for the per-scenario map.
const path = require('node:path');

// Same nested-uuid resolution fix as jest.base.cjs — uuid@14 is ESM-only with an
// `exports` map and lives under @kineticflux/shared-dto rather than svc's top
// level, which jest-resolve cannot traverse to. Resolve it the way Node does.
const uuidEntry = require.resolve('uuid', {
  paths: [path.join(__dirname, 'node_modules/@kineticflux/shared-dto/dist/shared')],
});

/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: '<rootDir>/test-support/jest-environment.cjs',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  roots: ['<rootDir>/test/chaos'],
  testRegex: '.*\\.chaos-spec\\.ts$',
  moduleNameMapper: { '^uuid$': uuidEntry, '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/tsconfig.test.json' }],
  },
  transformIgnorePatterns: ['node_modules/(?!(@kineticflux/runner|@mistralai/mistralai|@octokit|universal-user-agent|universal-github-app-jwt|before-after-hook))'],
  // Order matters. dotenv/config populates .env; setup-env-vars applies the
  // shared `??=` test defaults (and the assertTestDb backstop); setup-chaos-env
  // runs LAST so it can force-override the dev-machine endpoints .env supplies.
  // NB: setup-env-VARS, not the e2e tier's setup-env — the latter installs nock
  // IMDS interceptors, and nock patching `http` corrupts testcontainers'
  // dockerode streaming (the same reason the int tier keeps its distance).
  setupFiles: ['reflect-metadata', 'dotenv/config', '<rootDir>/test/setup-env-vars.ts', '<rootDir>/test/chaos/setup-chaos-env.ts'],
  setupFilesAfterEnv: ['<rootDir>/test-support/jest-esm-globals.ts'],
  // A single spec = container boot + full migration chain + a real outage and
  // recovery. 5 minutes is slack, not an expectation.
  testTimeout: 300_000,
  // Serial: each spec owns containers and mutates process-wide env before
  // dynamically importing app.module.js. Parallel workers would race both.
  maxWorkers: 1,
  // Mirrors the e2e/int tiers: ioredis reconnect timers and pg pools can outlive
  // app.close() by a beat and must not hang the run. Every container is removed
  // in an afterAll `finally` BEFORE this fires, with Ryuk as the backstop.
  forceExit: true,
};
