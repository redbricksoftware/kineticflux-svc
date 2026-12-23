import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { PartitionMaintenanceService } from './partitionMaintenance.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

interface MockQueryRunner {
  connect: jest.Mock;
  query: jest.Mock;
  release: jest.Mock;
  startTransaction: jest.Mock;
  commitTransaction: jest.Mock;
  rollbackTransaction: jest.Mock;
}

const TABLES = ['flow_runs', 'flow_run_vertex_results', 'run_artifacts'] as const;

describe('PartitionMaintenanceService', () => {
  let svc: PartitionMaintenanceService;
  let mockQueryRunner: MockQueryRunner;
  let mockDataSource: { createQueryRunner: jest.Mock };
  let mockLeaderLock: jest.Mocked<Pick<RedisLeaderLockService, 'acquire'>>;
  let executedSql: string[];

  beforeEach(async () => {
    executedSql = [];
    mockQueryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      // Default query behaviour models the common case: the target partition does
      // NOT yet exist (to_regclass → null) and the _default partition holds zero
      // in-range rows (count → 0), so every unit takes the plain CREATE path.
      query: jest.fn().mockImplementation((sql: string) => {
        executedSql.push(sql);
        if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
        if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"flowRunId", "enqueuedAt"' }]);
        if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
        if (sql.startsWith('WITH moved')) return Promise.resolve([{ moved: 0 }]);
        return Promise.resolve([]);
      }),
      release: jest.fn().mockResolvedValue(undefined),
      // Transaction lifecycle markers land in executedSql so ordering is assertable.
      startTransaction: jest.fn().mockImplementation(() => {
        executedSql.push('START TRANSACTION');
        return Promise.resolve();
      }),
      commitTransaction: jest.fn().mockImplementation(() => {
        executedSql.push('COMMIT');
        return Promise.resolve();
      }),
      rollbackTransaction: jest.fn().mockImplementation(() => {
        executedSql.push('ROLLBACK');
        return Promise.resolve();
      }),
    };
    mockDataSource = {
      createQueryRunner: jest.fn().mockReturnValue(mockQueryRunner),
    };
    mockLeaderLock = {
      acquire: jest.fn().mockResolvedValue(true),
    };

    const mod = await Test.createTestingModule({
      providers: [PartitionMaintenanceService, { provide: DataSource, useValue: mockDataSource }, { provide: RedisLeaderLockService, useValue: mockLeaderLock }],
    }).compile();

    svc = mod.get(PartitionMaintenanceService);
  });

  const createStatements = (): string[] => executedSql.filter((sql) => sql.startsWith('CREATE TABLE'));

  // ── leader-lock guard ──────────────────────────────────────────────────

  it('skips partition creation when leader lock is not acquired', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    await svc.createUpcomingPartitions();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('skips partition creation (safe) when leader lock acquire rejects', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('connection refused'));
    await svc.createUpcomingPartitions();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  // ── normal operation ───────────────────────────────────────────────────

  it('creates partitions for all three tables', async () => {
    await svc.createUpcomingPartitions();

    for (const table of TABLES) {
      const hasPartition = createStatements().some((sql) => sql.includes(table));
      expect(hasPartition).toBe(true);
    }
  });

  it('uses IF NOT EXISTS on the plain-create path for idempotency', async () => {
    await svc.createUpcomingPartitions();

    // Only the plain-create statements carry IF NOT EXISTS; existence-probe and
    // count queries are not CREATEs and are excluded by createStatements().
    expect(createStatements().length).toBe(TABLES.length * 3);
    for (const sql of createStatements()) {
      expect(sql.toUpperCase()).toContain('IF NOT EXISTS');
    }
  });

  // One failed run on the 25th left a month without partitions, and nothing said so.
  it('runs each day, for this month and the next two (svc-086-05)', async () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', svc.createUpcomingPartitions)).toMatchObject({ cronTime: '0 0 * * *' });
    jest.useFakeTimers({ now: new Date(2026, 10, 30, 12), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await svc.createUpcomingPartitions();
    } finally {
      jest.useRealTimers();
    }
    const flowRuns = createStatements().filter((sql) => sql.includes('"flow_runs"'));
    expect(flowRuns.map((sql) => /"(flow_runs_y\w+)".*FROM \('(\S+)'\) TO \('(\S+)'\)/.exec(sql)?.slice(1))).toEqual([
      ['flow_runs_y2026m11', '2026-11-01', '2026-12-01'],
      ['flow_runs_y2026m12', '2026-12-01', '2027-01-01'],
      ['flow_runs_y2027m01', '2027-01-01', '2027-02-01'],
    ]);
  });

  it('says that it skips a run because Redis does not answer (svc-086-05)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('connection refused'));
    await svc.createUpcomingPartitions();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
    error.mockRestore();
  });

  it('probes with to_regclass and counts the _default partition in-range before creating', async () => {
    await svc.createUpcomingPartitions();

    // A well-formed unit issues: to_regclass probe → in-range count → CREATE.
    expect(executedSql.some((sql) => sql.startsWith('SELECT to_regclass') && sql.includes('flow_runs_y'))).toBe(true);
    expect(executedSql.some((sql) => sql.startsWith('SELECT count(*)') && sql.includes('"flow_runs_default"') && sql.includes('WHERE') && sql.includes('"enqueuedAt"'))).toBe(true);
  });

  it('releases queryRunner in finally block even when a unit fails', async () => {
    // First query (the flow_runs to_regclass probe) rejects; the unit is isolated
    // and a single aggregate error is rethrown, but release still happens once.
    mockQueryRunner.query.mockRejectedValueOnce(new Error('DB error'));

    await expect(svc.createUpcomingPartitions()).rejects.toThrow(/Partition maintenance failed for \d+ unit/);

    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('calls connect before queries and releases after', async () => {
    const callOrder: string[] = [];
    mockQueryRunner.connect.mockImplementation(() => {
      callOrder.push('connect');
      return Promise.resolve();
    });
    mockQueryRunner.query.mockImplementation((sql: string) => {
      callOrder.push('query');
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });
    mockQueryRunner.release.mockImplementation(() => {
      callOrder.push('release');
      return Promise.resolve();
    });

    await svc.createUpcomingPartitions();

    expect(callOrder[0]).toBe('connect');
    expect(callOrder[callOrder.length - 1]).toBe('release');
  });

  // ── self-heal of an already-trapped _default partition (SVC-BUG-209) ─────

  it('skips a table entirely when its partition already exists (to_regclass hit)', async () => {
    // flow_runs partition already exists → no count, no CREATE, no heal for it.
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) {
        return Promise.resolve([{ reg: sql.includes('flow_runs_y') ? 'flow_runs_y' : null }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });

    await svc.createUpcomingPartitions();

    // No CREATE for flow_runs, and no in-range count probe for it either.
    expect(createStatements().some((sql) => sql.includes('flow_runs_y'))).toBe(false);
    expect(executedSql.some((sql) => sql.startsWith('SELECT count(*)') && sql.includes('"flow_runs_default"'))).toBe(false);
    // The other two tables still get created.
    expect(createStatements().some((sql) => sql.includes('flow_run_vertex_results_y'))).toBe(true);
    expect(createStatements().some((sql) => sql.includes('run_artifacts_y'))).toBe(true);
  });

  // CREATE … PARTITION OF locks the parent too. While it waited, every insert into the run tables waited behind it.
  it('plain-creates, with a limit on the wait for the lock, when the _default partition has zero in-range rows (svc-086-04)', async () => {
    await svc.createUpcomingPartitions();

    const creates = executedSql.flatMap((sql, i) => (sql.startsWith('CREATE TABLE') ? [executedSql.slice(i - 2, i + 2)] : []));
    expect(creates.length).toBeGreaterThan(0);
    for (const steps of creates) expect(steps).toEqual(['START TRANSACTION', "SET LOCAL lock_timeout = '5s'", expect.any(String), 'COMMIT']);
    expect(executedSql.some((sql) => sql.startsWith('ALTER TABLE') && sql.includes('DETACH'))).toBe(false);
    for (const sql of createStatements()) {
      expect(sql).toContain('IF NOT EXISTS');
    }
  });

  it('heals in a SINGLE transaction (DETACH → CREATE → move → ATTACH) when _default holds in-range rows', async () => {
    // flow_runs _default has 4 in-range rows → heal path; others stay at 0.
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"flowRunId", "enqueuedAt"' }]);
      if (sql.startsWith('SELECT count(*)') && sql.includes('WHERE') && sql.includes('"flow_runs_default"')) {
        return Promise.resolve([{ count: 4 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      if (sql.startsWith('WITH moved')) return Promise.resolve([{ moved: 4 }]);
      return Promise.resolve([]);
    });

    await svc.createUpcomingPartitions();

    const idx = (pred: (sql: string) => boolean): number => executedSql.findIndex(pred);
    const iDetach = idx((s) => s.startsWith('ALTER TABLE "flow_runs" DETACH PARTITION "flow_runs_default"'));
    const iCreate = idx((s) => s.startsWith('CREATE TABLE "flow_runs_y') && s.includes('PARTITION OF "flow_runs"'));
    const iMove = idx((s) => s.startsWith('WITH moved') && s.includes('"flow_runs_default"') && s.includes('INSERT INTO "flow_runs"'));
    const iAttach = idx((s) => s.startsWith('ALTER TABLE "flow_runs" ATTACH PARTITION "flow_runs_default" DEFAULT'));
    // Those of the other tables come after it.
    const iStart = executedSql.lastIndexOf('START TRANSACTION', iDetach);
    const iLockTimeout = iStart + 1;
    const iCommit = executedSql.indexOf('COMMIT', iDetach);
    expect(executedSql[iLockTimeout]).toContain('SET LOCAL lock_timeout');

    // every step present …
    for (const [name, i] of Object.entries({ iStart, iLockTimeout, iDetach, iCreate, iMove, iAttach, iCommit })) {
      expect(`${name}=${i}`).not.toContain('=-1');
    }
    // … and in the exact heal order, all inside one transaction. The lock_timeout
    // is set immediately after BEGIN, before the DETACH it guards.
    expect(iStart).toBeLessThan(iLockTimeout);
    expect(iLockTimeout).toBeLessThan(iDetach);
    expect(iDetach).toBeLessThan(iCreate);
    expect(iCreate).toBeLessThan(iMove);
    expect(iMove).toBeLessThan(iAttach);
    expect(iAttach).toBeLessThan(iCommit);

    // The heal CREATE is a bare PARTITION OF (default is detached, so IF NOT
    // EXISTS is unnecessary and the recipe is deterministic).
    expect(executedSql.find((s) => s.startsWith('CREATE TABLE "flow_runs_y'))).not.toContain('IF NOT EXISTS');
    expect(mockQueryRunner.rollbackTransaction).not.toHaveBeenCalled();
  });

  it('sets a txn-scoped lock_timeout (SVC-PERF-055) before the DETACH in the heal', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"flowRunId", "enqueuedAt"' }]);
      if (sql.startsWith('SELECT count(*)') && sql.includes('WHERE') && sql.includes('"flow_runs_default"')) {
        return Promise.resolve([{ count: 2 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      if (sql.startsWith('WITH moved')) return Promise.resolve([{ moved: 2 }]);
      return Promise.resolve([]);
    });

    await svc.createUpcomingPartitions();

    // SET LOCAL (txn-scoped) with a bounded timeout, emitted inside the txn.
    const lock = executedSql.find((s) => s.startsWith('SET LOCAL lock_timeout'));
    expect(lock).toBeDefined();
    expect(lock).toContain("'5s'");
  });

  it('moves rows with an EXPLICIT non-generated column list (never SELECT *) sourced from pg_attribute', async () => {
    // A GENERATED column (e.g. flow_run_vertex_results.durationMs) rejects
    // INSERT ... SELECT *; the move must name the movable columns from the
    // catalog. Model the catalog returning exactly two movable columns.
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"flowRunVertexResultId", "createdAt"' }]);
      if (sql.startsWith('SELECT count(*)') && sql.includes('WHERE') && sql.includes('"flow_run_vertex_results_default"')) {
        return Promise.resolve([{ count: 3 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      if (sql.startsWith('WITH moved')) return Promise.resolve([{ moved: 3 }]);
      return Promise.resolve([]);
    });

    await svc.createUpcomingPartitions();

    // The column list is resolved via pg_attribute + quote_ident, excluding
    // generated columns (attgenerated = '').
    const catalogProbe = executedSql.find((s) => s.startsWith('SELECT string_agg') && s.includes('flow_run_vertex_results'));
    expect(catalogProbe).toBeDefined();
    expect(catalogProbe).toContain('quote_ident(attname)');
    expect(catalogProbe).toContain("attgenerated = ''");

    const move = executedSql.find((s) => s.startsWith('WITH moved') && s.includes('"flow_run_vertex_results_default"'));
    expect(move).toBeDefined();
    // Explicit column list on BOTH the INSERT target and the SELECT projection.
    expect(move).toContain('INSERT INTO "flow_run_vertex_results" ("flowRunVertexResultId", "createdAt")');
    expect(move).toContain('SELECT "flowRunVertexResultId", "createdAt" FROM moved');
    expect(move).not.toContain('SELECT * FROM moved');
  });

  it('quotes the camelCase partition key in the in-range count and move for each table', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"id", "createdAt"' }]);
      // Force the heal path for every table so the move SQL is emitted.
      if (sql.startsWith('SELECT count(*)') && sql.includes('WHERE')) return Promise.resolve([{ count: 1 }]);
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      if (sql.startsWith('WITH moved')) return Promise.resolve([{ moved: 1 }]);
      return Promise.resolve([]);
    });

    await svc.createUpcomingPartitions();

    expect(executedSql.some((s) => s.startsWith('WITH moved') && s.includes('"flow_runs_default"') && s.includes('"enqueuedAt" >='))).toBe(true);
    expect(executedSql.some((s) => s.startsWith('WITH moved') && s.includes('"flow_run_vertex_results_default"') && s.includes('"createdAt" >='))).toBe(true);
    expect(executedSql.some((s) => s.startsWith('WITH moved') && s.includes('"run_artifacts_default"') && s.includes('"createdAt" >='))).toBe(true);
  });

  it('rolls back and isolates the unit when a heal step throws (other tables still created)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT string_agg')) return Promise.resolve([{ cols: '"flowRunId", "enqueuedAt"' }]);
      if (sql.startsWith('SELECT count(*)') && sql.includes('WHERE') && sql.includes('"flow_runs_default"')) {
        return Promise.resolve([{ count: 4 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      // The move inside the flow_runs heal blows up.
      if (sql.startsWith('WITH moved')) return Promise.reject(new Error('move exploded'));
      return Promise.resolve([]);
    });

    await expect(svc.createUpcomingPartitions()).rejects.toThrow(/Partition maintenance failed for 3 unit/);

    expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalledTimes(3);
    expect(executedSql[executedSql.findIndex((sql) => sql.startsWith('WITH moved')) + 1]).toBe('ROLLBACK');
    // Isolation: the other two tables were still provisioned.
    expect(createStatements().some((sql) => sql.includes('flow_run_vertex_results_y'))).toBe(true);
    expect(createStatements().some((sql) => sql.includes('run_artifacts_y'))).toBe(true);
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  // ── failure isolation across every table × month ─────────────────────────

  it('attempts every remaining table and month when one unit fails (no early abort)', async () => {
    // The flow_runs to_regclass probe fails for all months; the other two
    // tables must still be created for all months (2 tables × 3 months = 6).
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass') && sql.includes('flow_runs_y')) {
        return Promise.reject(new Error('probe failed'));
      }
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });

    // boot path provisions this month and the next two with checkDefaults
    await svc.onApplicationBootstrap();

    expect(createStatements().filter((sql) => sql.includes('flow_run_vertex_results_y')).length).toBe(3);
    expect(createStatements().filter((sql) => sql.includes('run_artifacts_y')).length).toBe(3);
    expect(createStatements().some((sql) => sql.includes('flow_runs_y'))).toBe(false);
  });

  it('still runs the _default-rows WARN after a unit fails (checkDefaults)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass') && sql.includes('flow_runs_y')) {
        return Promise.reject(new Error('probe failed'));
      }
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      // WARN count (no WHERE) reports misrouted rows for run_artifacts.
      if (sql.startsWith('SELECT count(*)') && !sql.includes('WHERE') && sql.includes('"run_artifacts_default"')) {
        return Promise.resolve([{ count: 9 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await svc.onApplicationBootstrap();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('run_artifacts_default'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('9 row(s)'));
    warnSpy.mockRestore();
  });

  it('rethrows one aggregate error naming the failed-unit count (cron surfaces it)', async () => {
    // flow_runs probe fails for its three months → exactly 3 failed units.
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass') && sql.includes('flow_runs_y')) {
        return Promise.reject(new Error('probe failed'));
      }
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });

    await expect(svc.createUpcomingPartitions()).rejects.toThrow(/Partition maintenance failed for 3 unit/);
  });

  // ── SVC-BUG-209: boot-time provisioning of current + next month ──────────────

  function monthTag(d: Date): string {
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `y${yyyy}m${mm}`;
  }

  it('provisions BOTH the current and next month partitions on boot (BUG-209)', async () => {
    const now = new Date();
    const curTag = monthTag(new Date(now.getFullYear(), now.getMonth(), 1));
    const nextTag = monthTag(new Date(now.getFullYear(), now.getMonth() + 1, 1));

    await svc.onApplicationBootstrap();

    for (const table of TABLES) {
      expect(createStatements().some((sql) => sql.includes(`${table}_${curTag}`))).toBe(true);
      expect(createStatements().some((sql) => sql.includes(`${table}_${nextTag}`))).toBe(true);
    }
    // 3 tables × 3 months
    expect(createStatements().length).toBe(9);
  });

  it('uses IF NOT EXISTS on the boot plain-create path so re-running is a no-op (BUG-209)', async () => {
    await svc.onApplicationBootstrap();
    for (const sql of createStatements()) {
      expect(sql.toUpperCase()).toContain('IF NOT EXISTS');
    }
    const firstCount = createStatements().length;
    await svc.onApplicationBootstrap();
    expect(createStatements().length).toBe(firstCount * 2);
  });

  it('is leader-locked on boot — skips when the lock is not acquired (BUG-209)', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    await svc.onApplicationBootstrap();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('does NOT crash boot when provisioning throws transiently (BUG-209)', async () => {
    mockQueryRunner.query.mockRejectedValue(new Error('DB not ready at boot'));

    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('does NOT crash boot when the leader lock acquire rejects (Redis down) (BUG-209)', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('WARNs when a _default partition holds misrouted rows (BUG-209)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      // WARN total count (no WHERE) for flow_runs reports 7; the in-range
      // decision count (WHERE) stays 0 so the unit plain-creates.
      if (sql.startsWith('SELECT count(*)') && !sql.includes('WHERE') && sql.includes('"flow_runs_default"')) {
        return Promise.resolve([{ count: 7 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await svc.onApplicationBootstrap();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('flow_runs_default'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('7 row(s)'));
    warnSpy.mockRestore();
  });

  it('does NOT WARN when all _default partitions are empty (BUG-209)', async () => {
    // default mock already reports every count as 0
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await svc.onApplicationBootstrap();

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('a failing WARN diagnostic count does not fail boot provisioning (BUG-209)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT to_regclass')) return Promise.resolve([{ reg: null }]);
      // Only the WARN total count (no WHERE) blows up; the in-range decision
      // count (WHERE) succeeds so provisioning is unaffected.
      if (sql.startsWith('SELECT count(*)') && !sql.includes('WHERE')) return Promise.reject(new Error('count blew up'));
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });

    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(createStatements().length).toBe(9);
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });
});
