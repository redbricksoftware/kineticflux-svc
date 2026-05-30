// @ts-check
import nest from '@kineticflux/eslint-config/nest';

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
    // Package-LOCAL guard (not part of the shared preset).
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "Decorator[expression.callee.name='PrimaryGeneratedColumn'][expression.arguments.0.value='uuid']",
          message:
            "Use @PrimaryUuidV7Column from @kineticflux/shared-dto instead. See meta/docs/superpowers/specs/2026-05-09-uuid-v7-identifiers-design.md.",
        },
      ],
    },
  },
];
