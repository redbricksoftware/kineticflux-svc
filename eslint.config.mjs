// @ts-check
import nest from '@kineticflux/eslint-config/nest';
import { esmCjsInteropRestrictedSyntaxSelectors } from '@kineticflux/eslint-config/restricted-syntax';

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
      'no-restricted-syntax': [
        'error',
        ...esmCjsInteropRestrictedSyntaxSelectors,
        {
          selector:
            "Decorator[expression.callee.name='PrimaryGeneratedColumn'][expression.arguments.0.value='uuid']",
          message:
            "Use @PrimaryUuidV7Column from @kineticflux/shared-dto instead. See meta/docs/superpowers/specs/2026-05-09-uuid-v7-identifiers-design.md.",
        },
      ],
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
];
