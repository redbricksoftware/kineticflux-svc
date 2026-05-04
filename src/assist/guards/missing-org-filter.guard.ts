import { DataSource } from 'typeorm';

export class MissingOrgFilterError extends Error {
  constructor(table: string, sql: string) {
    super(
      `MissingOrgFilterError: query against tenant-scoped table "${table}" lacks an organizationId predicate.\nSQL: ${sql}`,
    );
    this.name = 'MissingOrgFilterError';
  }
}

/**
 * Tenant-scoped tables, expressed in their lowercased form (because we match
 * against `sql.toLowerCase()` and Postgres double-quoted identifiers like
 * `"Flows"` keep their case in the SQL string but lowercase fine for the
 * substring check).
 *
 * - assist_conversation, assist_message: lowercase snake_case (unquoted in SQL).
 * - flows, flowruns, secretrefs, flowsecretbindings: TypeORM emits these as
 *   `"Flows"`, `"FlowRuns"`, `"SecretRefs"`, `"FlowSecretBindings"`; after
 *   `toLowerCase()` they become the strings below.
 *
 * `Templates` is intentionally NOT in this list — PLATFORM-scope templates
 * have `organizationId IS NULL` and are queried that way; including it would
 * either require a per-table exemption or false-positive on legitimate global
 * reads.
 */
export const TENANT_SCOPED_TABLES = [
  'assist_conversation',
  'assist_message',
  'flows',
  'flowruns',
  'flowsecretbindings',
  // Note: organizationId is nullable for platform admins; queries that filter by `organizationId IS NULL` are legitimate.
  'rolememberships',
  'secretaccesslogs',
  'secretrefs',
] as const;

// Matches `organizationId = ...`, `organizationId IN (...)`, `organizationId IS NULL`.
// The identifier may appear unquoted, double-quoted (`"organizationId"`), or
// alias-prefixed (`f.organizationId`). The leading `\b` covers the alias case;
// the optional quote characters cover the quoted case.
const ORG_PREDICATE_RX = /["']?\borganizationId\b["']?\s*(=|IN|IS\s+NULL)/i;

/**
 * Installs a query interceptor in non-prod environments. For SELECT/UPDATE/
 * DELETE statements that touch tenant-scoped tables but have no organizationId
 * predicate, throws MissingOrgFilterError. INSERTs are exempt — they always
 * set organizationId via the entity's column metadata.
 *
 * Production runs without the wrapper for zero overhead.
 */
export function installMissingOrgFilterGuard(ds: DataSource): void {
  if (process.env.NODE_ENV === 'production') return;
  const original = ds.createQueryRunner.bind(ds);
  ds.createQueryRunner = (mode?: 'master' | 'slave') => {
    const qr = original(mode);
    const wrap = qr.query.bind(qr);
    // Note: QueryRunner.query has overloads — the structured-result form is
    // `query(sql, parameters, useStructuredResult)` and TypeORM's
    // SelectQueryBuilder calls it with all three args. Forward `...rest` so
    // the third arg is preserved; otherwise typeorm sees `undefined` instead
    // of the QueryResult and crashes on `rawResults.length`.
    qr.query = async (sql: string, ...rest: unknown[]) => {
      const lower = sql.toLowerCase().trimStart();
      const isMutativeOrSelect =
        lower.startsWith('select') ||
        lower.startsWith('update') ||
        lower.startsWith('delete');
      if (isMutativeOrSelect) {
        for (const table of TENANT_SCOPED_TABLES) {
          if (lower.includes(table)) {
            const hasPredicate = ORG_PREDICATE_RX.test(sql);
            if (!hasPredicate) {
              throw new MissingOrgFilterError(table, sql);
            }
          }
        }
      }
      return (wrap as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
    };
    return qr;
  };
}
