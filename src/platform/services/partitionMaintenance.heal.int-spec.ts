/**
 * Real-Postgres integration test for PartitionMaintenanceService self-heal
 * (SVC-BUG-209). Mocked unit tests can prove the SQL *sequence* but not that the
 * DETACH → CREATE → move → ATTACH recipe actually relocates trapped rows on a
 * live partitioned table — exactly the bug class our project experience says
 * mocked svc tests hide. This spec provisions its own Postgres testcontainer,
 * builds the three partitioned parents + their DEFAULT partitions the way the
 * InitialSchema migration does, traps a row in `flow_runs_default`, then asserts
 * the heal creates the monthly partition, moves the row into it, empties the
 * default for that range, and re-attaches the default as DEFAULT.
 *
 * Self-contained (own container, ignores DB_* env). Runs in the `*.int-spec.ts`
 * tier (`npm run test:int`); needs Docker.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { PartitionMaintenanceService } from './partitionMaintenance.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const uuidv4 = (): string => randomUUID();

// Minimal partitioned schema — same partition keys and DEFAULT-partition shape
// as InitialSchema (flow_runs by "enqueuedAt"; the other two by "createdAt").
// The partition key must be part of the PK on a partitioned table.
//
// flow_run_vertex_results carries a STORED GENERATED column ("durationMs") that
// mirrors production — this is the column class that makes `INSERT … SELECT *`
// fail with "cannot insert a non-DEFAULT value into column ... — Column is a
// generated column", so healing this table exercises the explicit-column-list
// path (a mocked test of the old SELECT * recipe would have passed green).
const CREATE_SCHEMA_SQL = `
  CREATE TABLE "flow_runs" (
    "flowRunId"      uuid NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" uuid NOT NULL,
    "enqueuedAt"     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("flowRunId", "enqueuedAt")
  ) PARTITION BY RANGE ("enqueuedAt");
  CREATE TABLE "flow_runs_default" PARTITION OF "flow_runs" DEFAULT;

  CREATE TABLE "flow_run_vertex_results" (
    "flowRunVertexResultId" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organizationId"        uuid NOT NULL,
    "startedAt"             timestamptz,
    "finishedAt"            timestamptz,
    "durationMs"            bigint GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::bigint) STORED,
    "createdAt"             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("flowRunVertexResultId", "createdAt")
  ) PARTITION BY RANGE ("createdAt");
  CREATE TABLE "flow_run_vertex_results_default" PARTITION OF "flow_run_vertex_results" DEFAULT;

  CREATE TABLE "run_artifacts" (
    "runArtifactId"  uuid NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" uuid NOT NULL,
    "createdAt"      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("runArtifactId", "createdAt")
  ) PARTITION BY RANGE ("createdAt");
  CREATE TABLE "run_artifacts_default" PARTITION OF "run_artifacts" DEFAULT;
`;

// A fixed month with no dedicated partition. gen_random_uuid() is core in PG13+.
const TARGET_MONTH = new Date(2026, 2, 1); // March 2026 (local time — matches svc's Date math)
const IN_RANGE = '2026-03-15T12:00:00.000Z';
const OUT_OF_RANGE = '2026-05-15T12:00:00.000Z';

// The service resolves the private provisioning path; call it directly for
// precise month control (public entrypoints are bound to the wall clock).
interface ProvisionInternals {
  provisionPartitions(months: Date[], opts?: { checkDefaults?: boolean }): Promise<void>;
}

let container: StartedTestContainer;
let ds: DataSource;
let svc: PartitionMaintenanceService;

const alwaysLeader = { acquire: () => Promise.resolve(true) } as unknown as RedisLeaderLockService;

beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  ds = new DataSource({
    type: 'postgres',
    host: container.getHost(),
    port: container.getMappedPort(5432),
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    entities: [],
    logging: false,
  });
  await ds.initialize();
  await ds.query(CREATE_SCHEMA_SQL);

  svc = new PartitionMaintenanceService(ds, alwaysLeader);
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

/** All partition names attached under a parent, with their bound expression. */
async function partitionsOf(parent: string): Promise<Array<{ name: string; bound: string }>> {
  const rows = await ds.query<Array<{ name: string; bound: string }>>(
    `SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = $1
      ORDER BY c.relname`,
    [parent],
  );
  return rows;
}

describe('PartitionMaintenanceService self-heal (real Postgres)', () => {
  it('detaches, creates, moves the trapped row, and re-attaches DEFAULT', async () => {
    const orgId = uuidv4();
    const trappedRunId = uuidv4();
    const controlRunId = uuidv4();

    // Trap a row inside the target month (lands in flow_runs_default — the only
    // partition — because no March 2026 partition exists yet) plus a control row
    // OUTSIDE the range that must stay in default and never move.
    await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId", "enqueuedAt") VALUES ($1, $2, $3)`, [trappedRunId, orgId, IN_RANGE]);
    await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId", "enqueuedAt") VALUES ($1, $2, $3)`, [controlRunId, orgId, OUT_OF_RANGE]);

    // Precondition: no March 2026 partition; both rows sit in default.
    expect(await ds.query(`SELECT to_regclass('public."flow_runs_y2026m03"') AS reg`)).toEqual([{ reg: null }]);
    const trappedTableBefore = await ds.query<Array<{ t: string }>>(`SELECT tableoid::regclass::text AS t FROM "flow_runs" WHERE "flowRunId" = $1`, [trappedRunId]);
    expect(trappedTableBefore[0].t).toBe('flow_runs_default');

    // Act: provision the trapped month (all three tables; only flow_runs heals).
    await (svc as unknown as ProvisionInternals).provisionPartitions([TARGET_MONTH]);

    // 1) The monthly partition now exists.
    expect(await ds.query(`SELECT to_regclass('public."flow_runs_y2026m03"') AS reg`)).toEqual([{ reg: 'flow_runs_y2026m03' }]);

    // 2) The trapped row moved INTO the new partition (routed via the parent).
    const trappedTableAfter = await ds.query<Array<{ t: string }>>(`SELECT tableoid::regclass::text AS t FROM "flow_runs" WHERE "flowRunId" = $1`, [trappedRunId]);
    expect(trappedTableAfter[0].t).toBe('flow_runs_y2026m03');
    const inNewPart = await ds.query<Array<{ c: number }>>(`SELECT count(*)::int AS c FROM ONLY "flow_runs_y2026m03"`);
    expect(inNewPart[0].c).toBe(1);

    // 3) The default is empty FOR THAT RANGE (trapped row gone) but still holds
    //    the out-of-range control row — nothing outside the window was touched.
    const defaultInRange = await ds.query<Array<{ c: number }>>(`SELECT count(*)::int AS c FROM ONLY "flow_runs_default" WHERE "enqueuedAt" >= '2026-03-01' AND "enqueuedAt" < '2026-04-01'`);
    expect(defaultInRange[0].c).toBe(0);
    const controlTable = await ds.query<Array<{ t: string }>>(`SELECT tableoid::regclass::text AS t FROM "flow_runs" WHERE "flowRunId" = $1`, [controlRunId]);
    expect(controlTable[0].t).toBe('flow_runs_default');

    // 4) The default partition is re-attached AS DEFAULT alongside the new one.
    const parts = await partitionsOf('flow_runs');
    const names = parts.map((p) => p.name);
    expect(names).toContain('flow_runs_default');
    expect(names).toContain('flow_runs_y2026m03');
    expect(parts.find((p) => p.name === 'flow_runs_default')?.bound).toBe('DEFAULT');
    expect(parts.find((p) => p.name === 'flow_runs_y2026m03')?.bound).toContain("FROM ('2026-03-01");

    // Total rows preserved across the move (no loss, no duplication).
    const total = await ds.query<Array<{ c: number }>>(`SELECT count(*)::int AS c FROM "flow_runs"`);
    expect(total[0].c).toBe(2);
  });

  it('heals a table with a GENERATED column — moves rows and Postgres recomputes durationMs', async () => {
    // Use April (its own month, independent of the March test above) so this
    // table actually takes the heal path rather than skip-because-exists.
    const APRIL = new Date(2026, 3, 1);
    const orgId = uuidv4();
    const trappedId = uuidv4();
    const createdAt = '2026-04-10T12:00:00.000Z';
    const startedAt = '2026-04-10T12:00:00.000Z';
    const finishedAt = '2026-04-10T12:00:01.500Z'; // 1500 ms → durationMs = 1500

    // Trap a row in flow_run_vertex_results_default for April. durationMs is a
    // STORED generated column — do NOT (and cannot) set it explicitly.
    await ds.query(`INSERT INTO "flow_run_vertex_results" ("flowRunVertexResultId", "organizationId", "startedAt", "finishedAt", "createdAt") VALUES ($1, $2, $3, $4, $5)`, [trappedId, orgId, startedAt, finishedAt, createdAt]);

    // Precondition: it landed in the default and durationMs was computed there.
    const before = await ds.query<Array<{ t: string; d: number }>>(`SELECT tableoid::regclass::text AS t, "durationMs"::int AS d FROM "flow_run_vertex_results" WHERE "flowRunVertexResultId" = $1`, [trappedId]);
    expect(before[0].t).toBe('flow_run_vertex_results_default');
    expect(before[0].d).toBe(1500);

    // Act: provision April. The move here is the exact case that `SELECT *` fails
    // on — the explicit non-generated column list is what makes it succeed.
    await (svc as unknown as ProvisionInternals).provisionPartitions([APRIL]);

    // The monthly partition exists and the trapped row moved into it.
    expect(await ds.query(`SELECT to_regclass('public."flow_run_vertex_results_y2026m04"') AS reg`)).toEqual([{ reg: 'flow_run_vertex_results_y2026m04' }]);
    const after = await ds.query<Array<{ t: string; d: number }>>(`SELECT tableoid::regclass::text AS t, "durationMs"::int AS d FROM "flow_run_vertex_results" WHERE "flowRunVertexResultId" = $1`, [trappedId]);
    expect(after[0].t).toBe('flow_run_vertex_results_y2026m04');
    // durationMs survived the move — recomputed by Postgres in the destination.
    expect(after[0].d).toBe(1500);

    // Default is empty for the April range and re-attached as DEFAULT.
    const defaultInRange = await ds.query<Array<{ c: number }>>(`SELECT count(*)::int AS c FROM ONLY "flow_run_vertex_results_default" WHERE "createdAt" >= '2026-04-01' AND "createdAt" < '2026-05-01'`);
    expect(defaultInRange[0].c).toBe(0);
    const parts = await partitionsOf('flow_run_vertex_results');
    expect(parts.find((p) => p.name === 'flow_run_vertex_results_default')?.bound).toBe('DEFAULT');
    expect(parts.map((p) => p.name)).toContain('flow_run_vertex_results_y2026m04');
  });

  it('plain-creates the empty-default tables and is idempotent on a second run', async () => {
    // The other two tables had zero rows, so their March partitions were created
    // via the plain path in the first test. A re-run must be a clean no-op (the
    // to_regclass probe short-circuits) — no throw, no duplicate partitions.
    expect(await ds.query(`SELECT to_regclass('public."flow_run_vertex_results_y2026m03"') AS reg`)).toEqual([{ reg: 'flow_run_vertex_results_y2026m03' }]);
    expect(await ds.query(`SELECT to_regclass('public."run_artifacts_y2026m03"') AS reg`)).toEqual([{ reg: 'run_artifacts_y2026m03' }]);

    // Snapshot every parent's partition set, re-provision the same month, and
    // assert nothing changed — the probe short-circuits, adding no duplicates.
    const before = {
      flow_runs: (await partitionsOf('flow_runs')).map((p) => p.name).sort(),
      flow_run_vertex_results: (await partitionsOf('flow_run_vertex_results')).map((p) => p.name).sort(),
      run_artifacts: (await partitionsOf('run_artifacts')).map((p) => p.name).sort(),
    };
    expect(before.flow_runs).toContain('flow_runs_y2026m03');
    expect(before.flow_runs).toContain('flow_runs_default');

    await expect((svc as unknown as ProvisionInternals).provisionPartitions([TARGET_MONTH])).resolves.toBeUndefined();

    expect((await partitionsOf('flow_runs')).map((p) => p.name).sort()).toEqual(before.flow_runs);
    expect((await partitionsOf('flow_run_vertex_results')).map((p) => p.name).sort()).toEqual(before.flow_run_vertex_results);
    expect((await partitionsOf('run_artifacts')).map((p) => p.name).sort()).toEqual(before.run_artifacts);
  });
});
