import { DataSource, type QueryRunner, type ReplicationMode } from 'typeorm';
import { isInPlatformContext } from '../../platform/helpers/withPlatformContext.js';

export class MissingOrgFilterError extends Error {
  constructor(table: string, sql: string) {
    super(`MissingOrgFilterError: query against tenant-scoped table "${table}" lacks an organizationId predicate.\nSQL: ${sql}`);
    this.name = 'MissingOrgFilterError';
  }
}

/**
 * Tenant-scoped tables, in plural snake_case per the table-naming convention.
 * We match against `sql.toLowerCase()` so the substring check works regardless
 * of how TypeORM quotes identifiers in the emitted SQL.
 *
 * `templates` is intentionally NOT in this list — PLATFORM-scope templates
 * have `organizationId IS NULL` and are queried that way; including it would
 * either require a per-table exemption or false-positive on legitimate global
 * reads.
 *
 * `mcp_server_flows` and `mcp_server_tool_names` are intentionally NOT in this
 * list either (MCP-server review follow-up, 2026-07-26): neither entity has an
 * `organizationId` column at all — both are join-scoped through
 * `mcpServerId` → `mcp_servers.organizationId` (and `flowId` → `flows`), and
 * `McpServerManagementService` / `McpServerToolsetService` always load the
 * parent `McpServer` org-scoped FIRST, then query the children by
 * `mcpServerId` alone. Listing it here would therefore throw on every
 * legitimate child query rather than catch anything. Adding it would only make
 * sense alongside a migration that denormalizes `organizationId` onto the
 * table — a schema change, not a guard change.
 */
export const TENANT_SCOPED_TABLES = [
  'alerts',
  'assist_conversations',
  'assist_messages',
  'assist_undo_snapshots',
  // svc-03-F4: per-user Assist BYO-key config rows are tenant-scoped (point at
  // secret material); include them so a future org-leak regression trips this guard.
  'assist_user_configs',
  // roulette 2026-08-12-notification-1-7: the SVC-BUG-111 delivery-claim table
  // carries `organizationId` NOT NULL (FK -> organizations, ON DELETE CASCADE),
  // so it IS tenant-scoped. Its only write is an INSERT … ON CONFLICT (exempt),
  // and its only other statement is BillingEventDeliveriesPruneScheduler's
  // age-based DELETE, which spans orgs by design and carries the @cross-org
  // marker.
  'billing_event_deliveries',
  'credit_limit_states',
  // ROULETTE-2B: has organizationId + idx_dropped_llm_usage_org_occurred. Cross-org
  // platform reads (aggregate, replay) run under withPlatformContext (exempt);
  // per-run reads carry an organizationId predicate; inserts are exempt.
  'dropped_llm_usage_records',
  'flows',
  'flow_runs',
  'flow_secret_bindings',
  // roulette 2026-08-12-notification-1-7: in-app notification rows are
  // (organizationId, userId)-scoped on every read AND every write —
  // registering them required first giving markRead's UPDATE its tenant
  // predicate back (1-6), which was PK-only.
  'notifications',
  // Note: organizationId is nullable for platform admins; queries that filter by `organizationId IS NULL` are legitimate.
  'role_memberships',
  // svc-30-F2: pro_service_quotes has an organizationId FK and is tenant-scoped.
  // Admin reads (listAll/getAny/patchAdmin) are cross-org by design — they must
  // carry a `/* @cross-org: platform admin surface */` comment marker.
  'pro_service_quotes',
  'refused_flow_compute',
  'run_artifacts',
  'secret_access_logs',
  'secret_refs',
] as const;

// Matches `organizationId = ...`, `organizationId IN (...)`, `organizationId IS NULL`.
// The identifier may appear unquoted, double-quoted (`"organizationId"`), or
// alias-prefixed (`f.organizationId`). The leading `\b` covers the alias case;
// the optional quote characters cover the quoted case.
//
// svc-04-F4: KNOWN FALSE-NEGATIVE CLASSES — this is a whole-SQL string search,
// not a parsed AST check. The following cases satisfy the regex but do NOT mean
// the outer query's tenant table is properly org-scoped:
//   1. organizationId predicate lives in a subquery that filters a DIFFERENT table
//      (e.g. EXISTS (SELECT 1 FROM flows WHERE organizationId = $1)) while the
//      outer query's tenant table has no such predicate.
//   2. organizationId appears only inside a SQL comment body.
//   3. A JOIN to a tenant table that uses `organizationId` as the join key but
//      the outer SELECT's WHERE has no org filter.
// These are dev/CI-only defence-in-depth gaps (the guard is a no-op in prod).
// Compensating controls: org-scoping is independently enforced at the service layer
// and covered by per-service unit tests. Adding a structural SQL parser here is
// deferred — the guard's primary value is catching *obvious* missing-where oversights.
export const ORG_PREDICATE_RX = /["']?\borganizationId\b["']?\s*(=|IN|IS\s+NULL)/i;

// Strips leading whitespace and SQL comments (`/* ... */` and `-- ... \n`) so
// we can correctly classify statements that TypeORM prefixes with a comment via
// `.comment(...)`. Without this, the guard would skip the table check on any
// query whose first non-whitespace bytes are a comment.
const LEADING_COMMENTS_RX = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*/;

// Marker that opts a query out of the tenant-scope check. Required form:
// `/* @cross-org: <reason> */`. The reason is for the audit trail in the SQL
// log — the guard does not parse it. Use sparingly: only for identity-layer
// roll-ups (login, profile) and platform maintenance (TTL pruning) where the
// query is cross-org by design.
// Exported so cross-org callers can PIN their marker against the real contract
// in their own specs rather than against a copied string literal (a copy drifts
// silently, and the cost of drift is a query that throws in every non-prod env).
export const CROSS_ORG_MARKER_RX = /@cross-org:/i;

// TypeORM's internal cascade machinery emits its own SELECT-by-PK before
// every save() of an existing entity (SubjectDatabaseEntityLoader.load — see
// EntityPersistExecutor). That SELECT has no organizationId predicate, and
// we can't inject one because TypeORM writes the SQL itself. We exempt these
// queries by inspecting the call stack: the org check has already happened
// at the application layer in the org-scoped findOne that loaded the entity
// in the first place.
const TYPEORM_INTERNAL_LOADER_RX = /\b(SubjectDatabaseEntityLoader|EntityPersistExecutor)\b/;

function calledByTypeOrmInternalLoader(): boolean {
  // `Error.stack` lookup is dev-only-cheap — the guard short-circuits in
  // production via the NODE_ENV check at install time.
  const stack = new Error().stack;
  return stack !== undefined && TYPEORM_INTERNAL_LOADER_RX.test(stack);
}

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
  ds.createQueryRunner = (mode?: ReplicationMode): QueryRunner => {
    const qr = original(mode);
    const wrap: (...a: unknown[]) => Promise<unknown> = qr.query.bind(qr) as (...a: unknown[]) => Promise<unknown>;
    // Note: QueryRunner.query has overloads — the structured-result form is
    // `query(sql, parameters, useStructuredResult)` and TypeORM's
    // SelectQueryBuilder calls it with all three args. Forward `...rest` so
    // the third arg is preserved; otherwise typeorm sees `undefined` instead
    // of the QueryResult and crashes on `rawResults.length`.
    // Replace the (overloaded) query method with a guarding wrapper. Kept async
    // so the org-filter violation surfaces as a rejected Promise (matching the
    // original method's contract — callers await it). The cast bridges our
    // `(...unknown[])` wrapper to QueryRunner's overload signature.
    qr.query = (async (sql: string, ...rest: unknown[]): Promise<unknown> => {
      const lower = sql.toLowerCase();
      const stripped = lower.replace(LEADING_COMMENTS_RX, '');
      const isMutativeOrSelect = stripped.startsWith('select') || stripped.startsWith('update') || stripped.startsWith('delete');
      if (isMutativeOrSelect && !CROSS_ORG_MARKER_RX.test(sql) && !isInPlatformContext() && !calledByTypeOrmInternalLoader()) {
        for (const table of TENANT_SCOPED_TABLES) {
          // Use \b word-boundary so e.g. "flows" does not false-positive on
          // "mcp_server_flows" — underscores are word characters, so \bflows\b
          // only matches when the identifier is not preceded/followed by [A-Za-z0-9_].
          const tableRx = new RegExp(`\\b${table}\\b`);
          if (tableRx.test(lower)) {
            const hasPredicate = ORG_PREDICATE_RX.test(sql);
            if (!hasPredicate) {
              throw new MissingOrgFilterError(table, sql);
            }
          }
        }
      }
      return await wrap(sql, ...rest);
    }) as QueryRunner['query'];
    return qr;
  };
}
