import { DataSource } from 'typeorm';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from './missing-org-filter.guard.js';
import { withPlatformContext } from '../../platform/helpers/withPlatformContext.js';

type QueryFn = (sql: string, ...rest: unknown[]) => Promise<unknown>;

interface FakeQueryRunner {
  query: QueryFn;
}

function makeFakeDataSource(): { ds: DataSource; lastSql: string; lastRest: unknown[]; queryCalls: number } {
  const state = { lastSql: '', lastRest: [] as unknown[], queryCalls: 0 };
  const innerQuery: QueryFn = (sql, ...rest) => {
    state.lastSql = sql;
    state.lastRest = rest;
    state.queryCalls += 1;
    return Promise.resolve([]);
  };
  const ds = {
    createQueryRunner: () => {
      const qr: FakeQueryRunner = { query: innerQuery };
      return qr;
    },
  } as unknown as DataSource;
  return {
    ds,
    ...state,
    get lastSql() {
      return state.lastSql;
    },
    get lastRest() {
      return state.lastRest;
    },
    get queryCalls() {
      return state.queryCalls;
    },
  };
}

describe('installMissingOrgFilterGuard', () => {
  const prevEnv = process.env.NODE_ENV;
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
  });
  afterAll(() => {
    process.env.NODE_ENV = prevEnv;
  });

  it('throws on SELECT against tenant-scoped table without organizationId predicate', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "role_memberships" WHERE "userId" = $1', ['u1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  // SVC-TEST-123: the guard classifies select|update|delete identically (guard.ts
  // `isMutativeOrSelect`), but every prior throw-case here was a SELECT. If the
  // classification regressed to select-only, unscoped tenant UPDATE/DELETEs would
  // pass dev/CI unguarded — these two cases pin the UPDATE and DELETE arms directly.
  it('throws on UPDATE against a tenant-scoped table without organizationId predicate (SVC-TEST-123)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('UPDATE "flows" SET "name" = $1 WHERE "flowId" = $2', ['renamed', 'f1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  it('throws on DELETE against a tenant-scoped table without organizationId predicate or an @cross-org marker (SVC-TEST-123)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('DELETE FROM "secret_refs" WHERE "secretRefId" = $1', ['s1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  it('passes UPDATE/DELETE against a tenant-scoped table when the organizationId predicate IS present (SVC-TEST-123)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('UPDATE "flows" SET "name" = $1 WHERE "flowId" = $2 AND "organizationId" = $3', ['renamed', 'f1', 'org-A'])).resolves.toEqual([]);
    await expect(qr.query('DELETE FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2', ['s1', 'org-A'])).resolves.toEqual([]);
  });

  it('passes when SELECT contains organizationId predicate', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "role_memberships" WHERE "userId" = $1 AND "organizationId" = $2', ['u1', 'org-A'])).resolves.toEqual([]);
  });

  it('passes when SELECT carries an @cross-org: marker comment, even without organizationId predicate', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    const sql = '/* @cross-org: login permission roll-up */ SELECT * FROM "role_memberships" WHERE "userId" = $1';
    await expect(qr.query(sql, ['u1'])).resolves.toEqual([]);
  });

  it('passes when DELETE carries an @cross-org: marker comment', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    const sql = '/* @cross-org: TTL prune across all orgs */ DELETE FROM "secret_access_logs" WHERE "createdAt" < $1';
    await expect(qr.query(sql, [new Date()])).resolves.toEqual([]);
  });

  it('still throws when an UNRELATED comment appears but no marker and no orgId predicate', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    const sql = '/* not the marker */ SELECT * FROM "role_memberships" WHERE "userId" = $1';
    await expect(qr.query(sql, ['u1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  describe('TypeORM internal-loader exemption', () => {
    // TypeORM's SubjectDatabaseEntityLoader runs a SELECT-by-PK before every
    // save() of an existing entity to compute the cascade diff. The query has
    // no organizationId predicate (TypeORM doesn't know about org-scoping),
    // and we can't inject one. The org check happened earlier in the same
    // transaction via the application's org-scoped findOne. We exempt these
    // queries by inspecting the call stack for TypeORM's internal class names.

    class SubjectDatabaseEntityLoader {
      async load(qr: { query: QueryFn }, sql: string, params: unknown[]): Promise<unknown> {
        return qr.query(sql, params);
      }
    }

    class EntityPersistExecutor {
      async execute(qr: { query: QueryFn }, sql: string, params: unknown[]): Promise<unknown> {
        return qr.query(sql, params);
      }
    }

    it('exempts SELECTs originating from SubjectDatabaseEntityLoader (typical save() path)', async () => {
      const { ds } = makeFakeDataSource();
      installMissingOrgFilterGuard(ds);
      const qr = ds.createQueryRunner();
      const loader = new SubjectDatabaseEntityLoader();
      const sql = 'SELECT "Flow"."flowId" FROM "flows" "Flow" WHERE "Flow"."flowId" IN ($1)';
      await expect(loader.load(qr as unknown as { query: QueryFn }, sql, ['f1'])).resolves.toEqual([]);
    });

    it('exempts SELECTs originating from EntityPersistExecutor', async () => {
      const { ds } = makeFakeDataSource();
      installMissingOrgFilterGuard(ds);
      const qr = ds.createQueryRunner();
      const executor = new EntityPersistExecutor();
      const sql = 'SELECT "SecretRef"."secretRefId" FROM "secret_refs" "SecretRef" WHERE "SecretRef"."secretRefId" IN ($1)';
      await expect(executor.execute(qr as unknown as { query: QueryFn }, sql, ['s1'])).resolves.toEqual([]);
    });

    it('still throws for application-code calls that match the same SQL shape', async () => {
      const { ds } = makeFakeDataSource();
      installMissingOrgFilterGuard(ds);
      const qr = ds.createQueryRunner();
      // Same-shaped SQL but called directly (no TypeORM internal frame in the stack).
      const sql = 'SELECT "Flow"."flowId" FROM "flows" "Flow" WHERE "Flow"."flowId" IN ($1)';
      await expect(qr.query(sql, ['f1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
    });
  });

  describe('withPlatformContext ALS bypass', () => {
    it('does not throw on tenant-scoped query executed inside withPlatformContext', async () => {
      const { ds } = makeFakeDataSource();
      installMissingOrgFilterGuard(ds);
      const qr = ds.createQueryRunner();
      // No organizationId predicate — would normally throw MissingOrgFilterError.
      const sql = 'SELECT * FROM "flows" WHERE "flowId" = $1';
      await expect(withPlatformContext({ actorUserId: 'u-admin', actorRole: 'PLATFORM_ADMIN' }, () => qr.query(sql, ['f1']) as Promise<unknown>)).resolves.toEqual([]);
    });

    it('still throws outside the withPlatformContext boundary for the same SQL', async () => {
      const { ds } = makeFakeDataSource();
      installMissingOrgFilterGuard(ds);
      const qr = ds.createQueryRunner();
      const sql = 'SELECT * FROM "flows" WHERE "flowId" = $1';
      await expect(qr.query(sql, ['f1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
    });
  });

  // svc-03-F4: assist_user_configs must be in TENANT_SCOPED_TABLES so the guard
  // catches an org-scoping regression on per-user BYO-key config rows.
  it('throws for SELECT against assist_user_configs without organizationId predicate (svc-03-F4)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "assist_user_configs" WHERE "userId" = $1', ['u1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  it('passes for SELECT against assist_user_configs with organizationId predicate', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "assist_user_configs" WHERE "userId" = $1 AND "organizationId" = $2', ['u1', 'org-A'])).resolves.toEqual([]);
  });

  // MCP-server review follow-up (2026-07-26): `mcp_server_flows` is join-scoped
  // (no organizationId column — see the TENANT_SCOPED_TABLES doc), so the
  // service's real child query must NOT trip the guard. This also pins the
  // `\bflows\b` word boundary the `flows` entry relies on: underscores are word
  // characters, so `flows` must not match inside `mcp_server_flows`.
  it('does not throw for the join-scoped mcp_server_flows child query (and `flows` does not match inside it)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "mcp_server_flows" WHERE "mcpServerId" = $1', ['server-1'])).resolves.toEqual([]);
  });

  it('still throws for a genuine unscoped `flows` query (the boundary above does not blunt the real check)', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    await expect(qr.query('SELECT * FROM "flows" WHERE "flowId" = $1', ['f1'])).rejects.toBeInstanceOf(MissingOrgFilterError);
  });

  // svc-04-F4: document and test the known false-negative classes.
  // The guard is a best-effort safety net; these cases are known limitations.
  it('false-negative: an organizationId predicate in a subquery satisfies the guard even if the outer table is unscoped', async () => {
    const { ds } = makeFakeDataSource();
    installMissingOrgFilterGuard(ds);
    const qr = ds.createQueryRunner();
    // The organizationId predicate here belongs to a subquery, NOT to the flows
    // table in the outer SELECT. The guard incorrectly passes this — known limitation.
    const sql = 'SELECT * FROM "flows" WHERE "flowId" IN (SELECT "flowId" FROM "flow_runs" WHERE "organizationId" = $1)';
    // This is a known false-negative: the guard passes when it should ideally check
    // which table the predicate is scoped to. Document it with a non-throwing assertion.
    await expect(qr.query(sql, ['org-A'])).resolves.toEqual([]);
    // NOTE: this test CONFIRMS the known limitation, not correct behavior.
    // The compensating control is service-layer org-scoping + unit tests there.
  });
});
