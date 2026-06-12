/**
 * Refuse to boot in production when a required DB connection secret is unset.
 *
 * In dev the DataSource (both the AppModule TypeORM config and the migration
 * `data-source.ts`) defaults `DB_HOST` → localhost, `DB_USER`/`DB_PASSWORD` →
 * `postgres`, `DB_NAME` → kineticflux. Those defaults are convenient locally but
 * dangerous in production: a missing `DB_PASSWORD` would silently fall back to
 * the literal "postgres" and either connect to the wrong database or fail in a
 * confusing way. Mirror `assertVaultProductionConfig` / `assertAuthProductionConfig`
 * and fail loudly at boot instead (svc-W13/X1).
 *
 * Read-replica fallback: the `'read'` DataSource in `app.module.ts` falls back
 * each `DB_READ_*` to the corresponding writer `DB_*` var (then the dev default).
 * This means a single-DB deployment with NO `DB_READ_*` set sends read-replica
 * queries to the real writer host instead of 'localhost'. A partially-set
 * `DB_READ_*` config (some vars set, some not) is still rejected in production
 * because individual unset vars would silently fall back to the writer values,
 * which may not be the intended replica.
 *
 * Dev behavior is unchanged — this is a no-op unless NODE_ENV === 'production'.
 */
export function assertDbProductionConfig(): void {
  // svc-17-F5: treat 'staging' as a fail-closed environment too.  A migration
  // run against staging with NODE_ENV unset and partial env would otherwise
  // silently fall back to localhost/postgres — same risk as production.
  const env = process.env.NODE_ENV;
  if (env !== 'production' && env !== 'staging') return;

  // Writer (default) connection — host, name, user, password must all be set
  // explicitly so none silently falls back to the dev default.
  const writerRequired = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'] as const;
  for (const name of writerRequired) {
    if (!process.env[name]) {
      throw new Error(`FATAL: ${name} must be set in production (no silent default to localhost/postgres). Refusing to boot.`);
    }
  }

  // Read replica: if ANY DB_READ_* override is present the deployment is using a
  // distinct replica. Require the FULL set so no individual var silently falls
  // back to the writer's value (which may be a different host/credentials).
  // When NONE are set the read DataSource falls back to the writer vars (which
  // are already asserted above) — that is the correct single-DB-deploy path.
  const readVars = ['DB_READ_HOST', 'DB_READ_NAME', 'DB_READ_USER', 'DB_READ_PASSWORD'] as const;
  const anyReadSet = readVars.some((name) => !!process.env[name]);
  if (anyReadSet) {
    for (const name of readVars) {
      if (!process.env[name]) {
        throw new Error(`FATAL: ${name} must be set in production when configuring a read replica (partial DB_READ_* config falls back to the writer var, which may not be the intended replica). Refusing to boot.`);
      }
    }
  }
}
