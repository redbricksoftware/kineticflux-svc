/**
 * Integration tests (real Postgres testcontainer) for the flow-compute catch-up
 * sweep and the migration that makes it possible.
 *
 * Two things here cannot be proven by a mock, and both are load-bearing:
 *
 *   1. **The migration on a PARTITIONED parent.** `flow_runs` is
 *      `PARTITION BY RANGE ("enqueuedAt")`. The migration's claim is that
 *      `ADD COLUMN` and a non-unique partial `CREATE INDEX` recurse into every
 *      existing partition AND auto-attach to partitions created later (which
 *      PartitionMaintenanceService does at every boot). If that second half were
 *      wrong, next month's runs would silently fall off the index and the sweep
 *      would sequential-scan the whole table. This file runs the REAL migration
 *      class against a real partitioned table and then attaches a new partition
 *      to check.
 *
 *   2. **The candidate predicate.** Imported as {@link UNCHARGED_TERMINAL_RUNS_SQL}
 *      rather than paraphrased, so a change to the sweep's WHERE is exercised
 *      here for real: NULL-vs-NOT-NULL semantics, the `make_interval` grace
 *      window, enum comparison, ordering, and the LIMIT.
 *
 * Harness mirrors runsReconciler.vertexSweep.int-spec.ts (testcontainers
 * Postgres, hand-rolled minimal schema, per-test cleanup).
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { AddComputeChargedAtToFlowRuns1780470000000 } from '../../migrations/1780470000000-AddComputeChargedAtToFlowRuns.js';
import { AddFlowRunsComputeAttempts1781400000000 } from '../../migrations/1781400000000-AddFlowRunsComputeAttempts.js';
import { CreateRefusedFlowComputeAndCreditLimitStates1781540000000 } from '../../migrations/1781540000000-CreateRefusedFlowComputeAndCreditLimitStates.js';
import { FORGET_REFUSED_RUNS_SQL, SWEEP_BATCH_SIZE, SWEEP_GRACE_SECONDS, UNCHARGED_TERMINAL_RUNS_SQL } from './flowComputeSweep.schedule.js';

const uuid = (): string => randomUUID();

const INDEX_NAME = 'idx_flow_runs_compute_uncharged';

/**
 * `flow_runs` reduced to the columns the sweep touches, but partitioned exactly
 * as the real table is — the partitioning is the point of this file, so it is
 * the one structural detail that is NOT simplified away.
 */
const CREATE_SCHEMA_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'run_compute_status_enum') THEN
      CREATE TYPE run_compute_status_enum AS ENUM
        ('QUEUED','RUNNING','SUCCEEDED','FAILED','TIMED_OUT','CANCELLED');
    END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS "flow_runs" (
    "flowRunId"      uuid NOT NULL,
    "organizationId" text NOT NULL,
    "flowId"         uuid,
    "status"         run_compute_status_enum NOT NULL,
    "enqueuedAt"     timestamptz NOT NULL,
    "startedAt"      timestamptz,
    "finishedAt"     timestamptz,
    PRIMARY KEY ("flowRunId", "enqueuedAt")
  ) PARTITION BY RANGE ("enqueuedAt");
  CREATE TABLE IF NOT EXISTS "flow_runs_2026_08" PARTITION OF "flow_runs"
    FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
  CREATE TABLE IF NOT EXISTS "flow_runs_default" PARTITION OF "flow_runs" DEFAULT;
`;

interface CandidateRow {
  flowRunId: string;
  organizationId: string;
  finishedAt: string;
}

let container: StartedTestContainer;
let ds: DataSource;

/** Minutes ago, as a timestamp — the grace window is expressed in minutes here. */
function minutesAgo(n: number): Date {
  return new Date(Date.now() - n * 60_000);
}

async function insertRun(row: { status: string; organizationId?: string; startedAt?: Date | null; finishedAt?: Date | null; computeChargedAt?: Date | null; enqueuedAt?: Date }): Promise<string> {
  const flowRunId = uuid();
  await ds.query(
    `INSERT INTO "flow_runs" ("flowRunId","organizationId","status","enqueuedAt","startedAt","finishedAt","computeChargedAt")
     VALUES ($1,$2,$3::run_compute_status_enum,$4,$5,$6,$7)`,
    [flowRunId, row.organizationId ?? 'org-a', row.status, row.enqueuedAt ?? new Date('2026-08-15T00:00:00Z'), row.startedAt ?? null, row.finishedAt ?? null, row.computeChargedAt ?? null],
  );
  return flowRunId;
}

/** Runs the real sweep SELECT and returns the run ids it would charge, in order. */
async function pickCandidates(limit = SWEEP_BATCH_SIZE): Promise<string[]> {
  return (await pickRows(limit)).map((r) => r.flowRunId);
}

function pickRows(limit: number, after?: CandidateRow, withoutOrgs: string[] = []): Promise<CandidateRow[]> {
  return ds.query(UNCHARGED_TERMINAL_RUNS_SQL, [limit, SWEEP_GRACE_SECONDS, after?.finishedAt ?? null, after?.flowRunId ?? null, withoutOrgs]);
}

/** Every relation (parent or partition) carrying the sweep's partial index. */
/**
 * Tables carrying the sweep index — the PARENT plus every partition it recursed into.
 *
 * This must walk `pg_inherits`, NOT match on index NAME. Postgres names a
 * partition's child index by its own convention (`flow_runs_default_finishedAt_idx`),
 * never by inheriting the parent's name, so a `indexname LIKE 'idx_flow_runs_…%'`
 * filter matches the parent only and reports a working migration as broken.
 */
async function tablesWithSweepIndex(): Promise<string[]> {
  const rows: Array<{ tablename: string }> = await ds.query(
    `SELECT c.relname AS tablename
       FROM pg_class p
       JOIN pg_index ix ON ix.indexrelid = p.oid
       JOIN pg_class c ON c.oid = ix.indrelid
      WHERE p.relname = $1
      UNION
     SELECT childtab.relname AS tablename
       FROM pg_inherits i
       JOIN pg_class parent ON parent.oid = i.inhparent
       JOIN pg_class child ON child.oid = i.inhrelid
       JOIN pg_index cix ON cix.indexrelid = child.oid
       JOIN pg_class childtab ON childtab.oid = cix.indrelid
      WHERE parent.relname = $1
      ORDER BY tablename`,
    [INDEX_NAME],
  );
  return rows.map((r) => r.tablename);
}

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
  // For the migration of the refused runs.
  await ds.query(`CREATE TABLE "organizations" ("organizationId" uuid PRIMARY KEY)`);
  await ds.query(`CREATE TABLE "unsent_usage" ("body" jsonb NOT NULL)`);
  await ds.query(`CREATE TABLE "token_webhook_configs" ("organizationId" uuid PRIMARY KEY, "tokenSvcOrgId" text)`);

  // The REAL migration, against the REAL partitioned shape.
  const qr = ds.createQueryRunner();
  try {
    await new AddComputeChargedAtToFlowRuns1780470000000().up(qr);
    await new AddFlowRunsComputeAttempts1781400000000().up(qr);
    await new CreateRefusedFlowComputeAndCreditLimitStates1781540000000().up(qr);
  } finally {
    await qr.release();
  }
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

afterEach(async () => {
  await ds.query(`DELETE FROM "flow_runs"`);
});

describe('migration 1780470000000 on a partitioned flow_runs', () => {
  it('adds computeChargedAt to the parent and every existing partition', async () => {
    const rows: Array<{ table_name: string }> = await ds.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'computeChargedAt' ORDER BY table_name`);
    expect(rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(['flow_runs', 'flow_runs_2026_08', 'flow_runs_default']));
  });

  it('creates the partial index on the parent and recurses into existing partitions', async () => {
    expect(await tablesWithSweepIndex()).toEqual(expect.arrayContaining(['flow_runs', 'flow_runs_2026_08', 'flow_runs_default']));
  });

  /**
   * The claim the migration comment makes and the one that would fail silently:
   * PartitionMaintenanceService adds next month's partition at boot, long after
   * this migration ran. If the partitioned index did not propagate, those runs
   * would fall off the index and the sweep would degrade to a full scan.
   */
  it('auto-creates the index on a partition attached AFTER the migration ran', async () => {
    await ds.query(`CREATE TABLE "flow_runs_2027_01" PARTITION OF "flow_runs" FOR VALUES FROM ('2027-01-01') TO ('2027-02-01')`);
    try {
      expect(await tablesWithSweepIndex()).toContain('flow_runs_2027_01');
    } finally {
      await ds.query(`DROP TABLE "flow_runs_2027_01"`);
    }
  });

  it('is reversible: down() drops the index and the column, and up() restores them', async () => {
    const migration = new AddComputeChargedAtToFlowRuns1780470000000();
    const qr = ds.createQueryRunner();
    try {
      await migration.down(qr);
      expect(await tablesWithSweepIndex()).toEqual([]);
      const cols: unknown[] = await ds.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'flow_runs' AND column_name = 'computeChargedAt'`);
      expect(cols).toHaveLength(0);

      await migration.up(qr);
      expect(await tablesWithSweepIndex()).toContain('flow_runs');
    } finally {
      await qr.release();
    }
  });
});

describe('UNCHARGED_TERMINAL_RUNS_SQL against real Postgres', () => {
  it('picks a started, finished, terminal, unmarked run past the grace window', async () => {
    const id = await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(20), finishedAt: minutesAgo(10) });
    expect(await pickCandidates()).toEqual([id]);
  });

  it.each(['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED'])('picks a %s run — every terminal status is billable compute', async (status) => {
    const id = await insertRun({ status, startedAt: minutesAgo(20), finishedAt: minutesAgo(10) });
    expect(await pickCandidates()).toEqual([id]);
  });

  it.each(['QUEUED', 'RUNNING'])('ignores a %s run', async (status) => {
    await insertRun({ status, startedAt: minutesAgo(20), finishedAt: minutesAgo(10) });
    expect(await pickCandidates()).toEqual([]);
  });

  it('ignores a run that never started — queued-then-cancelled is free by ruling', async () => {
    await insertRun({ status: 'CANCELLED', startedAt: null, finishedAt: minutesAgo(10) });
    expect(await pickCandidates()).toEqual([]);
  });

  it('picks a run that was cancelled while it waited for its next attempt, in the order of the others (svc-986-03)', async () => {
    const later = await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(20), finishedAt: minutesAgo(10) });
    const waiting = await insertRun({ status: 'CANCELLED', startedAt: null, finishedAt: minutesAgo(15) });
    await ds.query(`UPDATE "flow_runs" SET "computeAttempts" = '[{"attempt": 1, "ms": 10000}]' WHERE "flowRunId" = $1`, [waiting]);
    expect(await pickCandidates()).toEqual([waiting, later]);
  });

  it('ignores an already-marked run — this is what stops the sweep re-posting forever', async () => {
    await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(20), finishedAt: minutesAgo(10), computeChargedAt: new Date() });
    expect(await pickCandidates()).toEqual([]);
  });

  it('leaves a freshly-finished run to the terminal listener until the grace window elapses', async () => {
    const id = await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(5), finishedAt: minutesAgo(1) });
    expect(await pickCandidates()).toEqual([]);

    await ds.query(`UPDATE "flow_runs" SET "finishedAt" = $2 WHERE "flowRunId" = $1`, [id, minutesAgo(10)]);
    expect(await pickCandidates()).toEqual([id]);
  });

  it('returns oldest-finished first so a backlog drains in order', async () => {
    const newest = await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(30), finishedAt: minutesAgo(5) });
    const oldest = await insertRun({ status: 'FAILED', startedAt: minutesAgo(90), finishedAt: minutesAgo(60) });
    const middle = await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(60), finishedAt: minutesAgo(30) });

    expect(await pickCandidates()).toEqual([oldest, middle, newest]);
  });

  it('caps the batch and resumes from where it stopped on the next pass', async () => {
    const ids: string[] = [];
    // i counts DOWN from 5, so finishedAt goes 50→10 minutes ago: `ids` is already
    // oldest-first. Reversing it here asserted the NEWEST two, which is the opposite
    // of the documented drain order the sibling test pins.
    for (let i = 5; i >= 1; i--) ids.push(await insertRun({ status: 'SUCCEEDED', startedAt: minutesAgo(i * 20), finishedAt: minutesAgo(i * 10) }));
    const oldestFirst = ids;

    const firstPass = await pickCandidates(2);
    expect(firstPass).toEqual(oldestFirst.slice(0, 2));

    // Stamping the marker is what removes a row from the candidate set.
    await ds.query(`UPDATE "flow_runs" SET "computeChargedAt" = NOW() WHERE "flowRunId" = ANY($1)`, [firstPass]);
    expect(await pickCandidates(2)).toEqual(oldestFirst.slice(2, 4));
  });

  it('goes on behind a row, also among runs that finished at the same time, and leaves organizations out', async () => {
    const at = minutesAgo(30);
    for (const organizationId of ['org-a', 'org-b', 'org-a', 'org-b']) await insertRun({ status: 'SUCCEEDED', organizationId, startedAt: minutesAgo(40), finishedAt: at });
    // Microseconds, which a Date would lose.
    await ds.query(`UPDATE "flow_runs" SET "finishedAt" = "finishedAt" + interval '7 microseconds'`);
    const all = await pickRows(10);
    expect(await pickRows(10, all[1])).toEqual(all.slice(2));
    expect(await pickRows(10, undefined, ['org-a'])).toEqual(all.filter((r) => r.organizationId === 'org-b'));
  });

  it('sweeps every organization in one pass — it is a system job with no request org', async () => {
    const a = await insertRun({ status: 'SUCCEEDED', organizationId: 'org-a', startedAt: minutesAgo(40), finishedAt: minutesAgo(30) });
    const b = await insertRun({ status: 'FAILED', organizationId: 'org-b', startedAt: minutesAgo(30), finishedAt: minutesAgo(20) });

    expect(await pickCandidates()).toEqual([a, b]);
  });

  it('finds runs in the default partition and a dated one alike', async () => {
    const dated = await insertRun({ status: 'SUCCEEDED', enqueuedAt: new Date('2026-08-15T00:00:00Z'), startedAt: minutesAgo(40), finishedAt: minutesAgo(30) });
    const defaulted = await insertRun({ status: 'SUCCEEDED', enqueuedAt: new Date('2030-01-01T00:00:00Z'), startedAt: minutesAgo(30), finishedAt: minutesAgo(20) });

    expect(await pickCandidates()).toEqual([dated, defaulted]);
  });
});

it('forgets refused runs that are gone or charged after all, and keeps those that are still uncharged', async () => {
  const org = uuid();
  await ds.query(`INSERT INTO "organizations" VALUES ($1)`, [org]);
  const [uncharged, charged] = [await insertRun({ status: 'SUCCEEDED' }), await insertRun({ status: 'SUCCEEDED', computeChargedAt: new Date() })];
  await ds.query(`INSERT INTO "refused_flow_compute" ("flowRunId", "organizationId", "refusals", "lastRefusal") SELECT id, $2, 10, 'x' FROM unnest($1::uuid[]) id`, [[uncharged, charged, uuid()], org]);
  await ds.query(FORGET_REFUSED_RUNS_SQL);
  expect(await ds.query(`SELECT "flowRunId" FROM "refused_flow_compute"`)).toEqual([{ flowRunId: uncharged }]);
});
