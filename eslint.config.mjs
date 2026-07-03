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
