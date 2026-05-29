import { InitialSchema1700000000000 } from './1700000000000-InitialSchema.js';
import { AddMongoDbAndWoocommerceAuthTypes1780094969135 } from './1780094969135-AddMongoDbAndWoocommerceAuthTypes.js';

/**
 * Explicit, ordered migration list. Native ESM cannot resolve the
 * `src/migrations/*.ts` / `${__dirname}/migrations/*{.ts,.js}` globs the
 * CJS build used, so every migration is imported and listed here. Append new
 * migrations in timestamp order.
 */
export const MIGRATIONS = [InitialSchema1700000000000, AddMongoDbAndWoocommerceAuthTypes1780094969135];
