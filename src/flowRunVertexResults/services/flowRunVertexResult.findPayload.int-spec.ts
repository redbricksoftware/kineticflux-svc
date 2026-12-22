/**
 * Integration tests (real Postgres testcontainer) for VERTEXFIX Task 6 — the
 * NULL-safe READ path.
 *
 * Task 3 fixed the WRITE path (VERTEX_PAYLOAD_ROW_LOOKUP_SQL / upsertPayload):
 * non-loop vertex-result rows are now correctly keyed `iterationIndex = NULL`.
 * The READ path (`FlowRunVertexResultService.findPayload`, via
 * VERTEX_PAYLOAD_READ_ROW_SQL) was out of that task's scope and kept comparing
 * `"iterationIndex" = 0`, which never matches a NULL-keyed row — every
 * non-loop vertex 404'd on "view payload". This file proves the fixed
 * predicate matches real Postgres NULL semantics (`NULL = NULL` is NULL, not
 * true) exactly the way the write-path int-spec already proves for
 * VERTEX_PAYLOAD_ROW_LOOKUP_SQL — a read-after-write regression test through
 * the real lookup for a NULL-keyed row, not a mock.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { VERTEX_PAYLOAD_READ_ROW_SQL } from './flowRunVertexResult.service.js';

const uuid = (): string => randomUUID();

/** Shape of the columns VERTEX_PAYLOAD_READ_ROW_SQL projects. */
type PayloadReadRow = {
  inputPayload: unknown;
  outputPayload: unknown;
  payloadPurgedAt: string | Date | null;
};

const CREATE_SCHEMA_SQL = `
  CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'frvr_read_status_enum') THEN
      CREATE TYPE frvr_read_status_enum AS ENUM ('BUILDING','BUILT','FAILED','FAILED_HANDLED','CANCELLED','SKIPPED','CACHED');
    END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS "flow_run_vertex_results" (
    "flowRunVertexResultId" uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
    "organizationId" text NOT NULL DEFAULT 'org-1',
    "flowRunId"      uuid NOT NULL,
    "vertexId"       text NOT NULL,
    "iterationIndex" integer,
    "loopIterationPath" text,
    "componentId"    text NOT NULL DEFAULT '',
    "status"         frvr_read_status_enum NOT NULL DEFAULT 'BUILDING',
    "eventSeq"       bigint NOT NULL DEFAULT 0,
    "inputPayload"   jsonb,
    "outputPayload"  jsonb,
    "payloadPurgedAt" timestamptz
  );
  CREATE INDEX IF NOT EXISTS ix_frvr_read_run_vertex_iter
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex");
  CREATE INDEX IF NOT EXISTS ix_frvr_read_run_vertex_path
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "loopIterationPath");
`;

let container: StartedTestContainer;
let ds: DataSource;
let flowRunId: string;

async function insertRow(row: {
  flowRunId: string;
  vertexId: string;
  iterationIndex: number | null;
  /** Defaults to what both writers derive from `iterationIndex` for an old runner. */
  loopIterationPath?: string | null;
  organizationId?: string;
  inputPayload?: Record<string, unknown> | null;
  outputPayload?: Record<string, unknown> | null;
  payloadPurgedAt?: Date | null;
  status?: string;
  eventSeq?: string | number;
}): Promise<void> {
  await ds.query(
    `INSERT INTO "flow_run_vertex_results"
       ("organizationId","flowRunId","vertexId","iterationIndex","loopIterationPath","inputPayload","outputPayload","payloadPurgedAt","status","eventSeq")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      row.organizationId ?? 'org-1',
      row.flowRunId,
      row.vertexId,
      row.iterationIndex,
      row.loopIterationPath !== undefined ? row.loopIterationPath : row.iterationIndex === null ? null : String(row.iterationIndex),
      row.inputPayload ? JSON.stringify(row.inputPayload) : null,
      row.outputPayload ? JSON.stringify(row.outputPayload) : null,
      row.payloadPurgedAt ?? null,
      row.status ?? 'BUILDING',
      row.eventSeq ?? 0,
    ],
  );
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

beforeEach(() => {
  flowRunId = uuid();
});

afterEach(async () => {
  await ds.query(`DELETE FROM "flow_run_vertex_results"`);
});

describe('VERTEX_PAYLOAD_READ_ROW_SQL (findPayload NULL-safe read path)', () => {
  it('a null iterationIndex param matches the NULL-keyed non-loop row and returns its payload columns', async () => {
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-1', inputPayload: { host: 'sftp.example.com' }, outputPayload: { ok: true } });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v1', 'org-1', null, null]);
    expect(rows).toHaveLength(1);
    expect(rows[0].inputPayload).toEqual({ host: 'sftp.example.com' });
    expect(rows[0].outputPayload).toEqual({ ok: true });
  });

  it('an iterationIndex=0 param does NOT match when only a NULL-keyed row exists (strict back-compat: 0 means loop-iteration-0, not "non-loop")', async () => {
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-1', outputPayload: { ok: true } });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v1', 'org-1', null, 0]);
    expect(rows).toHaveLength(0);
  });

  it('a numeric iterationIndex param matches only the exact loop-iteration row, not the sibling NULL row', async () => {
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: null, organizationId: 'org-1', outputPayload: { nonLoop: true } });
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: 0, organizationId: 'org-1', outputPayload: { iter: 0 } });
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: 2, organizationId: 'org-1', outputPayload: { iter: 2 } });

    const iter2 = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-loop', 'org-1', null, 2]);
    expect(iter2).toHaveLength(1);
    expect(iter2[0].outputPayload).toEqual({ iter: 2 });

    const iter0 = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-loop', 'org-1', null, 0]);
    expect(iter0).toHaveLength(1);
    expect(iter0[0].outputPayload).toEqual({ iter: 0 });

    const nonLoop = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-loop', 'org-1', null, null]);
    expect(nonLoop).toHaveLength(1);
    expect(nonLoop[0].outputPayload).toEqual({ nonLoop: true });
  });

  it('does not match a row belonging to a different organizationId (SQL-level org-scoping)', async () => {
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-attacker', outputPayload: { secret: true } });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v1', 'org-victim', null, null]);
    expect(rows).toHaveLength(0);
  });

  it('returns a purged payload row with null payload columns and a non-null payloadPurgedAt', async () => {
    const purgedAt = new Date('2026-07-19T00:00:00.000Z');
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-1', inputPayload: null, outputPayload: null, payloadPurgedAt: purgedAt });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v1', 'org-1', null, null]);
    expect(rows).toHaveLength(1);
    expect(rows[0].inputPayload).toBeNull();
    expect(rows[0].outputPayload).toBeNull();
    expect(new Date(rows[0].payloadPurgedAt!).toISOString()).toBe(purgedAt.toISOString());
  });

  it('when a duplicate NULL-keyed pair exists (residual write race), the payload-bearing row wins over a payload-less duplicate even with a lower eventSeq', async () => {
    // Simulates the real race this table has no unique constraint to prevent:
    // the run-events consumer's SELECT-then-INSERT wrote a payload-less row at
    // a LATER eventSeq (status advanced further), while the payload HTTP
    // path's SELECT-then-INSERT wrote a payload-bearing row at an EARLIER
    // eventSeq. The read path must still surface the payload-bearing row.
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-1', status: 'BUILT', eventSeq: 900, inputPayload: null, outputPayload: null });
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, organizationId: 'org-1', status: 'BUILDING', eventSeq: 100, inputPayload: { host: 'sftp.example.com' }, outputPayload: { ok: true } });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v1', 'org-1', null, null]);
    expect(rows).toHaveLength(1);
    expect(rows[0].inputPayload).toEqual({ host: 'sftp.example.com' });
    expect(rows[0].outputPayload).toEqual({ ok: true });
  });
});

describe('VERTEX_PAYLOAD_READ_ROW_SQL (loopIterationPath addressing, R2)', () => {
  /** Four nested iterations of one body vertex; only TWO distinct iterationIndex values. */
  async function seedNested(): Promise<void> {
    for (const [inner, path] of [
      [0, '0.0'],
      [1, '0.1'],
      [0, '1.0'],
      [1, '1.1'],
    ] as Array<[number, string]>) {
      await insertRow({ flowRunId, vertexId: 'v-nested', iterationIndex: inner, loopIterationPath: path, organizationId: 'org-1', outputPayload: { path } });
    }
  }

  it('a path param reaches ONE nested iteration — the index alone cannot', async () => {
    await seedNested();

    for (const path of ['0.0', '0.1', '1.0', '1.1']) {
      const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-nested', 'org-1', path, null]);
      expect(rows).toHaveLength(1);
      expect(rows[0].outputPayload).toEqual({ path });
    }
  });

  it('the path wins over a conflicting iterationIndex — it is the key, the index is display', async () => {
    await seedNested();

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-nested', 'org-1', '1.1', 0]);
    expect(rows).toHaveLength(1);
    expect(rows[0].outputPayload).toEqual({ path: '1.1' });
  });

  it('omitting the path falls back to the iterationIndex predicate, so pre-R2 clients keep working', async () => {
    await seedNested();

    // Two rows share iterationIndex 0 ('0.0' and '1.0'); without a path the
    // caller gets one of them via the ORDER BY rather than an error or a 404 —
    // the same best-effort answer they got before the discriminator existed.
    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-nested', 'org-1', null, 0]);
    expect(rows).toHaveLength(1);
    expect(['0.0', '1.0']).toContain((rows[0].outputPayload as { path: string }).path);
  });

  it('does not cross orgs when addressed by path', async () => {
    await insertRow({ flowRunId, vertexId: 'v-nested', iterationIndex: 1, loopIterationPath: '1.1', organizationId: 'org-attacker', outputPayload: { secret: true } });

    const rows = await ds.query<PayloadReadRow[]>(VERTEX_PAYLOAD_READ_ROW_SQL, [flowRunId, 'v-nested', 'org-victim', '1.1', null]);
    expect(rows).toHaveLength(0);
  });
});
