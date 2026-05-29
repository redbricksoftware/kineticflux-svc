import { InitialSchema1700000000000 } from './1700000000000-InitialSchema.js';

/**
 * Explicit, ordered migration list. Native ESM cannot resolve the
 * `src/migrations/*.ts` / `${__dirname}/migrations/*{.ts,.js}` globs the
 * CJS build used, so every migration is imported and listed here. Append new
 * migrations in timestamp order.
 */
export const MIGRATIONS = [InitialSchema1700000000000];
