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
    // Package-LOCAL guard (not part of the shared preset). The runner is a process of its own: svc
    // knows it by its catalog (src/catalog), its commit (runner.commit) and its `probe` and
    // `triggers` modes. As a package it would bring the SDKs of all vendors back into this process.
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [{ group: ['@kineticflux/runner', '@kineticflux/runner/*'], message: 'svc must not import the runner. Use the catalog, or a mode of the runner.' }],
        },
      ],
    },
  },
];
