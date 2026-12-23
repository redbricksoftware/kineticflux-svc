/**
 * Pure env-parsing helper for the writer + read-replica Postgres connection
 * identity (host/port/username/password/database).
 *
 * Lives in this leaf module for the same reason as `dbPoolConfig.ts` (its
 * sibling for pool *sizing*): a unit spec can exercise it without importing
 * the whole Nest decorator graph, and `data-source.ts` (migrations) uses it
 * beside `app.module.ts`. The four `TypeOrmModule.forRoot` DataSources there (writer,
 * read-replica, health-primary, health-replica) each pair to one of the two
 * roles below and previously repeated these fallback chains inline —
 * extracted here so the chains can't drift between the app pool and the
 * health-probe pool that targets the same physical database.
 */

export interface PgConnectionConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}

/**
 * Resolves the writer ('primary') or read-replica ('read') connection
 * identity from `process.env`, read at call time (matches every other helper
 * in this directory — no caching, so tests can mutate `process.env` freely).
 *
 * 'read' falls back through the corresponding writer `DB_*` var before the
 * dev default: a single-DB deployment (no `DB_READ_*` set) sends
 * read-replica queries to the REAL writer host rather than 'localhost', so
 * `@InjectRepository(Entity, 'read')` works correctly without requiring a
 * dedicated replica. A configured replica still wins when `DB_READ_*` is
 * set. In production, a PARTIAL `DB_READ_*` config (some vars set, some not)
 * is rejected by `assertDbProductionConfig()` at boot.
 */
export function buildPgConnection(role: 'primary' | 'read'): PgConnectionConfig {
  if (role === 'read') {
    return {
      host: process.env.DB_READ_HOST ?? process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_READ_PORT ?? process.env.DB_PORT ?? 5432),
      username: process.env.DB_READ_USER ?? process.env.DB_USER ?? 'postgres',
      password: process.env.DB_READ_PASSWORD ?? process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_READ_NAME ?? process.env.DB_NAME ?? 'kineticflux',
    };
  }
  return {
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
    database: process.env.DB_NAME ?? 'kineticflux',
  };
}
