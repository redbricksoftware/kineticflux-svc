// Unit-test config — native ESM via ts-jest (mirrors runner/eval-svc/token-svc).
// Requires NODE_OPTIONS=--experimental-vm-modules (set in package.json scripts);
// jest 30 + ts-jest default-esm throws "Cannot use import statement outside a
// module" without it.
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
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
