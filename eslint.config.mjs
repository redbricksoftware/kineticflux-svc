// @ts-check
import nest from '@kineticflux/eslint-config/nest';
import { esmCjsInteropRestrictedSyntaxSelectors } from '@kineticflux/eslint-config/restricted-syntax';

// Package-LOCAL `no-restricted-syntax` selectors, shared by the global block and
// the connectors-scoped block below. ESLint REPLACES (does not merge) an array
// rule option when a later config block re-specifies it, so any scoped block
// that adds a selector must re-list these or it silently drops them.
const svcRestrictedSyntax = [
  ...esmCjsInteropRestrictedSyntaxSelectors,
  {
    selector: "Decorator[expression.callee.name='PrimaryGeneratedColumn'][expression.arguments.0.value='uuid']",
    message: 'Use @PrimaryUuidV7Column from @kineticflux/shared-dto instead. See meta/docs/superpowers/specs/2026-05-09-uuid-v7-identifiers-design.md.',
  },
  // svc-954-01: a text of a vendor, a database or an agent can quote a credential, and a cut one is not
  // recognized by anything that cleans the text later. By name, so what is cut under another name, or not at a
  // fixed length, is not seen.
  ...['callee.object.name', 'callee.object.property.name'].map((name) => ({
    selector: `CallExpression[callee.property.name=/^(slice|substring|substr)$/][arguments.0.value=0]:matches([arguments.1.type='Literal'], [arguments.1.name=/^[A-Z_]+$/])[${name}=/^(message|stack|reason|text|rawBody|responseBody|errorText|errorMessage|errMsg)$/]`,
    message: 'Take credentials out of the text before it is cut: cleanAndCut() of src/shared/cleanAndCut.ts. If the text is no message of an error or a vendor, disable this rule here and say what it is.',
  })),
];

// RES-SVC-10. Every connector OAuth callback and token-mint service calls a
// vendor endpoint with a raw `fetch`. `fetch` has NO default timeout, so a
// slow or blackholed vendor holds the request — and, on the token-mint path,
// the run awaiting the credential — open until OS TCP teardown. All ~46 call
// sites now pass `AbortSignal.timeout(30_000)`; these selectors are what stops
// the 47th from arriving without one.
//
// The ban is on an UNBOUNDED fetch, not on `fetch` itself: a bare-`fetch` ban
// would demand converting every site to `fetchPinned`, whose SSRF pinning these
// hardcoded-vendor-endpoint callers do not need. `fetchPinned` is a different
// callee name and is never matched.
const unboundedFetchSelectors = [
  {
    selector: 'CallExpression[callee.name="fetch"] > ObjectExpression:not(:has(> Property[key.name="signal"]))',
    message: 'This fetch() has no `signal`. Vendor HTTP in src/connectors/services/ must pass AbortSignal.timeout(30_000) (the convention every *Token.service.ts / *Oauth.service.ts already follows), or go through fetchPinned.',
  },
  {
    selector: 'CallExpression[callee.name="fetch"][arguments.length=1]',
    message: 'This fetch() has no init object and therefore no `signal`. Pass { signal: AbortSignal.timeout(30_000) } — fetch has no default timeout.',
  },
  {
    selector: 'CallExpression[callee.name="fetch"] > Identifier.arguments:nth-child(2)',
    message: 'fetch() init passed as a variable, so the `signal` cannot be verified here. Inline the init object with signal: AbortSignal.timeout(30_000).',
  },
];

export default [
  {
    ignores: ['eslint.config.mjs'],
  },
  ...nest,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Package-LOCAL guard (not part of the shared preset). This block's
    // `no-restricted-syntax` REPLACES (does not merge) the nest preset's
    // ESM/CJS-interop guards globally, so re-include the combined selectors here
    // — src/agents/ imports ipaddr.js (the G5 egress class) and the auth utils
    // import jsonwebtoken. See the eslint-config "Consumer hazard" README note.
    rules: {
      'no-restricted-syntax': ['error', ...svcRestrictedSyntax],
    },
  },
  {
    // Package-LOCAL guard (RES-SVC-10) — see `unboundedFetchSelectors` above for
    // the rationale. Re-lists svcRestrictedSyntax because this rule option
    // REPLACES rather than merges.
    files: ['src/connectors/services/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...svcRestrictedSyntax, ...unboundedFetchSelectors],
    },
  },
  {
    // Package-LOCAL override (not part of the shared preset).
    // `no-console` (nest preset) is correct for app code, but these surfaces run
    // pre-/around-DI where the NestJS logger isn't available yet, or are
    // never-shipped test harness diagnostics:
    //   - src/main.ts: bootstrap warn + FATAL boot error before the DI Logger exists.
    //   - *StartupAssertions.ts: vault-readiness banner emitted during early boot.
    //   - test/**: e2e setup/teardown + diagnostic logging (testcontainer boot,
    //     trigram-threshold tuning) — not production code.
    files: ['src/main.ts', 'src/**/*StartupAssertions.ts', 'test/**'],
    rules: { 'no-console': 'off' },
  },
  {
    // `expect(repo.find).toHaveBeenCalled…` hands the mock to jest without ever
    // calling it, so an unbound `this` cannot matter. Stays on for real code.
    files: ['**/*.spec.ts'],
    rules: { '@typescript-eslint/unbound-method': 'off' },
  },
  {
    // Package-LOCAL guard (not part of the shared preset — the nest preset
    // carries no no-restricted-imports rule at all, per SVC-ARCH-001).
    //
    // svc has no choice but to reach into @kineticflux/runner/dist/** deep
    // paths today (220 import sites under dist/connectors/** + dist/engine/**)
    // because runner ships no `exports` map (main=dist/index.js only) — the
    // durable fix is runner publishing a stable public surface for those
    // modules, tracked separately as needs-coordination. This rule closes the
    // one part fixable from svc alone: nothing stops a future import from
    // reaching into runner's EXECUTABLE surface (dist/worker/**  — BullMQ,
    // TypeORM, ioredis, pino), which would pull worker-only infra into the
    // API process. No current import does this (verified via grep); this
    // rule keeps it that way.
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@kineticflux/runner/dist/worker', '@kineticflux/runner/dist/worker/*'],
              message: 'svc must never import runner/dist/worker/** — that is the executable surface (BullMQ/TypeORM/ioredis/pino), not the engine library. Use runner/dist/connectors/** or runner/dist/engine/** (SVC-ARCH-001).',
            },
          ],
        },
      ],
    },
  },
];
