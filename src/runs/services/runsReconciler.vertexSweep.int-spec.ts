/**
 * Integration tests (real Postgres testcontainer) for VERTEXFIX Task 5 — the
 * boot-time sweep that closes out orphaned vertex rows
 * (`RunsReconcilerService.reconcileOrphanedVertexRows`, whose orphan-selecting
 * WHERE is the exported {@link ORPHANED_VERTEX_ID_SUBQUERY}).
 *
 * A mock cannot prove the SQL-level pieces this file exercises against real
 * Postgres semantics:
 *   1. The `IN (SELECT … JOIN flow_runs … LIMIT)` predicate flips ONLY BUILDING
 *      rows whose parent run is terminal, and leaves BUILDING-on-non-terminal
 *      and already-terminal vertex rows untouched.
 *   2. `finishedAt = COALESCE("finishedAt", NOW())` sets the timestamp when NULL
 *      and never overwrites an existing one.
 *   3. `durationMs` is a GENERATED STORED column — the sweep never references it,
 *      and Postgres would ERROR if it tried to write one. Including the real
 *      generated column proves the UPDATE succeeds and durationMs recomputes
 *      from the new `finishedAt`.
 *   4. Cross-org: a single pass sweeps orphans across every organization.
 *
 * Mirrors the harness of flowRunVertexResult.upsertPayload/findPayload int-specs
 * (testcontainers Postgres, hand-rolled minimal schema, per-test cleanup), but
 * adds the parent `flow_runs` table so the sweep's JOIN is exercised for real.
 * The service runs the same predicate via a QueryBuilder UPDATE (`result.affected`
 * is the reliable batch count); this file embeds the shared predicate constant in
 * an equivalent full UPDATE and asserts final DB state.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { ORPHANED_VERTEX_ID_SUBQUERY, WORKER_INTERRUPTED_VERTEX_ERROR } from './runsReconciler.service.js';

const uuid = (): string => randomUUID();

// The full UPDATE the service issues via QueryBuilder, reconstructed around the
// shared predicate constant (`:limit` → a fixed 1000 for the test). Keeping the
// predicate as the single shared source means a change to the orphan-selection
// logic is exercised here for real.
const SWEEP_SQL = `
  UPDATE "flow_run_vertex_results"
     SET "status"     = 'CANCELLED',
         "error"      = $1::jsonb,
         "finishedAt" = COALESCE("finishedAt", NOW()),
         "updatedAt"  = NOW()
   WHERE ${ORPHANED_VERTEX_ID_SUBQUERY.replace(':limit', '1000')}
`;

const CREATE_SCHEMA_SQL = `
  CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'frvr_sweep_status_enum') THEN
      CREATE TYPE frvr_sweep_status_enum AS ENUM
        ('PENDING','BUILDING','BUILT','CACHED','FAILED','FAILED_HANDLED','SKIPPED','TIMED_OUT','CANCELLED');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'run_sweep_status_enum') THEN
      CREATE TYPE run_sweep_status_enum AS ENUM
        ('QUEUED','RUNNING','SUCCEEDED','FAILED','TIMED_OUT','CANCELLED');
    END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS "flow_runs" (
    "flowRunId" uuid PRIMARY KEY,
    "status"    run_sweep_status_enum NOT NULL
  );
  CREATE TABLE IF NOT EXISTS "flow_run_vertex_results" (
    "flowRunVertexResultId" uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
    "organizationId" text NOT NULL DEFAULT 'org-1',
    "flowRunId"      uuid NOT NULL,
    "vertexId"       text NOT NULL,
    "iterationIndex" integer,
    "componentId"    text NOT NULL DEFAULT '',
    "status"         frvr_sweep_status_enum NOT NULL DEFAULT 'BUILDING',
    "startedAt"      timestamptz,
    "finishedAt"     timestamptz,
    -- Real GENERATED STORED column (mirrors migration 1780235869000, widened
    -- to bigint by 1780610000000-WidenDurationMsToBigint / RW-DURMS): the
    -- sweep must never write it; Postgres errors if the UPDATE targets it.
    "durationMs"     bigint GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::bigint) STORED,
    "error"          jsonb,
    "eventSeq"       bigint NOT NULL DEFAULT 0,
    "updatedAt"      timestamptz
  );
  CREATE INDEX IF NOT EXISTS ix_frvr_sweep_run_status
    ON "flow_run_vertex_results" ("flowRunId", "status");
`;

interface VertexRow {
  flowRunVertexResultId: string;
  status: string;
  finishedAt: string | null;
  // Raw pg driver returns bigint (oid 20) as a string, not a number — read as
  // text explicitly (see getVertex) and parse with Number() where needed.
  // durationMs values are always far below Number.MAX_SAFE_INTEGER (2^53 ms
  // ≈ 285,616 years), so the round-trip is lossless.
  durationMs: string | null;
  error: Record<string, unknown> | null;
  updatedAt: string | null;
}

let container: StartedTestContainer;
let ds: DataSource;

async function insertRun(status: string): Promise<string> {
  const flowRunId = uuid();
  await ds.query(`INSERT INTO "flow_runs" ("flowRunId","status") VALUES ($1,$2::run_sweep_status_enum)`, [flowRunId, status]);
  return flowRunId;
}

async function insertVertex(row: { flowRunId: string; vertexId?: string; organizationId?: string; status: string; startedAt?: Date | null; finishedAt?: Date | null; error?: Record<string, unknown> | null }): Promise<string> {
  const id = uuid();
  await ds.query(
    `INSERT INTO "flow_run_vertex_results"
       ("flowRunVertexResultId","organizationId","flowRunId","vertexId","status","startedAt","finishedAt","error")
     VALUES ($1,$2,$3,$4,$5::frvr_sweep_status_enum,$6,$7,$8)`,
    [id, row.organizationId ?? 'org-1', row.flowRunId, row.vertexId ?? 'v1', row.status, row.startedAt ?? null, row.finishedAt ?? null, row.error ? JSON.stringify(row.error) : null],
  );
  return id;
}

async function getVertex(id: string): Promise<VertexRow> {
  const rows: VertexRow[] = await ds.query(
    `SELECT "flowRunVertexResultId","status"::text,"finishedAt","durationMs"::text,"error","updatedAt"
       FROM "flow_run_vertex_results" WHERE "flowRunVertexResultId" = $1`,
    [id],
  );
  return rows[0];
}

async function countStatus(status: string): Promise<number> {
  const rows: Array<{ n: number }> = await ds.query(`SELECT count(*)::int AS n FROM "flow_run_vertex_results" WHERE "status" = $1::frvr_sweep_status_enum`, [status]);
  return rows[0].n;
}

async function runSweep(): Promise<void> {
  await ds.query(SWEEP_SQL, [JSON.stringify(WORKER_INTERRUPTED_VERTEX_ERROR)]);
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
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

afterEach(async () => {
  await ds.query(`DELETE FROM "flow_run_vertex_results"`);
  await ds.query(`DELETE FROM "flow_runs"`);
});

describe('orphaned-vertex sweep (ORPHANED_VERTEX_ID_SUBQUERY against real Postgres)', () => {
  it('flips a BUILDING row whose parent run is terminal to CANCELLED with WORKER_INTERRUPTED and sets finishedAt', async () => {
    const runId = await insertRun('FAILED');
    const startedAt = new Date('2026-07-20T00:00:00.000Z');
    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt, finishedAt: null });

    await runSweep();

    const row = await getVertex(vertexId);
    expect(row.status).toBe('CANCELLED');
    expect(row.error).toEqual({ ...WORKER_INTERRUPTED_VERTEX_ERROR });
    expect(row.finishedAt).not.toBeNull();
    expect(row.updatedAt).not.toBeNull();
    // durationMs (GENERATED) recomputed from the new finishedAt — proves the
    // sweep never wrote it directly (Postgres would have errored otherwise) and
    // the column stays correct. This gap is already > 24.855 days (int4's
    // ~2.147B ms bound) whenever this suite runs more than ~25 days after the
    // hardcoded startedAt above — the RW-DURMS overflow this file guards
    // against — so this assertion alone is a live regression check, not just
    // the dedicated bigint test below.
    expect(row.durationMs).not.toBeNull();
    expect(Number(row.durationMs)).toBeGreaterThan(0);
  });

  it('RW-DURMS: durationMs survives a span far beyond int4 range (>24.855 days / 2^31 ms) without overflowing', async () => {
    // 45 days = 3,888,000,000 ms — comfortably past int4's 2,147,483,647 cap,
    // deterministic (no reliance on wall-clock drift like the test above).
    const runId = await insertRun('FAILED');
    const startedAt = new Date('2026-01-01T00:00:00.000Z');
    const finishedAt = new Date('2026-02-15T00:00:00.000Z'); // +45 days
    const expectedDurationMs = finishedAt.getTime() - startedAt.getTime();
    expect(expectedDurationMs).toBeGreaterThan(2 ** 31);

    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt, finishedAt: null });

    // Directly set finishedAt first (bypassing the sweep) to prove the plain
    // generated-column computation itself doesn't overflow at INSERT/UPDATE
    // time, independent of the sweep's COALESCE path exercised above.
    await ds.query(`UPDATE "flow_run_vertex_results" SET "finishedAt" = $2 WHERE "flowRunVertexResultId" = $1`, [vertexId, finishedAt]);
    const direct = await getVertex(vertexId);
    expect(Number(direct.durationMs)).toBe(expectedDurationMs);

    // And through the sweep's own UPDATE (COALESCE leaves the existing
    // finishedAt untouched, but the sweep still recomputes durationMs since
    // it's a STORED generated column — the UPDATE must not error).
    await runSweep();
    const swept = await getVertex(vertexId);
    expect(swept.status).toBe('CANCELLED');
    expect(Number(swept.durationMs)).toBe(expectedDurationMs);
  });

  it('leaves a BUILDING row untouched when its parent run is still RUNNING (legit in-flight)', async () => {
    const runId = await insertRun('RUNNING');
    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt: new Date(), finishedAt: null });

    await runSweep();

    const row = await getVertex(vertexId);
    expect(row.status).toBe('BUILDING');
    expect(row.finishedAt).toBeNull();
    expect(row.error).toBeNull();
  });

  it('leaves a BUILDING row untouched when its parent run is still QUEUED', async () => {
    const runId = await insertRun('QUEUED');
    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt: null, finishedAt: null });

    await runSweep();
    expect((await getVertex(vertexId)).status).toBe('BUILDING');
  });

  it('leaves an already-terminal vertex row (BUILT) untouched even on a terminal parent', async () => {
    const runId = await insertRun('SUCCEEDED');
    const finishedAt = new Date('2026-07-20T00:00:05.000Z');
    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILT', startedAt: new Date('2026-07-20T00:00:00.000Z'), finishedAt });

    await runSweep();

    const row = await getVertex(vertexId);
    expect(row.status).toBe('BUILT');
    expect(row.error).toBeNull();
    expect(new Date(row.finishedAt!).toISOString()).toBe(finishedAt.toISOString());
  });

  it('never overwrites an existing finishedAt (COALESCE) while still cancelling the orphan', async () => {
    const runId = await insertRun('TIMED_OUT');
    const preexistingFinishedAt = new Date('2026-07-20T00:00:03.000Z');
    // Pathological but possible: a BUILDING row that already carries a finishedAt.
    const vertexId = await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt: new Date('2026-07-20T00:00:00.000Z'), finishedAt: preexistingFinishedAt });

    await runSweep();

    const row = await getVertex(vertexId);
    expect(row.status).toBe('CANCELLED');
    expect(new Date(row.finishedAt!).toISOString()).toBe(preexistingFinishedAt.toISOString());
  });

  it('sweeps orphans under every terminal parent status (SUCCEEDED/FAILED/CANCELLED/TIMED_OUT)', async () => {
    const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];
    const ids: string[] = [];
    for (const status of terminal) {
      const runId = await insertRun(status);
      ids.push(await insertVertex({ flowRunId: runId, status: 'BUILDING', startedAt: new Date(), finishedAt: null }));
    }

    await runSweep();

    expect(await countStatus('CANCELLED')).toBe(terminal.length);
    for (const id of ids) {
      expect((await getVertex(id)).status).toBe('CANCELLED');
    }
  });

  it('sweeps orphans across multiple organizations in a single pass (cross-org by design)', async () => {
    const runA = await insertRun('FAILED');
    const runB = await insertRun('CANCELLED');
    const a = await insertVertex({ flowRunId: runA, organizationId: 'org-a', status: 'BUILDING', startedAt: new Date(), finishedAt: null });
    const b = await insertVertex({ flowRunId: runB, organizationId: 'org-b', status: 'BUILDING', startedAt: new Date(), finishedAt: null });

    await runSweep();

    expect(await countStatus('CANCELLED')).toBe(2);
    expect((await getVertex(a)).status).toBe('CANCELLED');
    expect((await getVertex(b)).status).toBe('CANCELLED');
  });
});
