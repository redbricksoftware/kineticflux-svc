/**
 * Integration tests (real Postgres testcontainer) for the VERTEXFIX
 * iterationIndex NULL-vs-0 fix. Covers the two SQL-semantic pieces that a mock
 * cannot prove:
 *
 *   1. VERTEX_PAYLOAD_ROW_LOOKUP_SQL — the NULL-safe existing-row lookup that
 *      upsertPayload runs. A null param must match a NULL-keyed row and NOT a
 *      `iterationIndex = 0` row (and vice-versa); a numeric param must match the
 *      exact loop row. `= NULL` never matches — that was the original bug.
 *   2. HealDuplicateVertexPayloadStubRows migration — merges the stub payloads
 *      onto the NULL-keyed sibling + deletes the stub, and re-keys orphan stubs
 *      to NULL, leaving exactly one row per vertex.
 *
 * A minimal, non-partitioned schema is used — partitioning is orthogonal to the
 * SQL logic under test and is validated separately by the dev-DB rehearsal
 * (iterationIndex is not the partition key, so re-keying is an in-place UPDATE).
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { DataSource } from 'typeorm';
import { VERTEX_PAYLOAD_ROW_LOOKUP_SQL } from './flowRunVertexResult.service.js';
import { HealDuplicateVertexPayloadStubRows1780320000000 } from '../../migrations/1780320000000-HealDuplicateVertexPayloadStubRows.js';

const uuid = (): string => randomUUID();

const CREATE_SCHEMA_SQL = `
  CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'frvr_status_enum') THEN
      CREATE TYPE frvr_status_enum AS ENUM ('BUILDING','BUILT','FAILED','FAILED_HANDLED','CANCELLED','SKIPPED','CACHED');
    END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS "flow_run_vertex_results" (
    "flowRunVertexResultId" uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
    "flowRunId"      uuid NOT NULL,
    "vertexId"       text NOT NULL,
    "iterationIndex" integer,
    "componentId"    text NOT NULL DEFAULT '',
    "status"         frvr_status_enum NOT NULL DEFAULT 'BUILDING',
    "eventSeq"       bigint NOT NULL DEFAULT 0,
    "inputPayload"   jsonb,
    "outputPayload"  jsonb,
    "updatedAt"      timestamptz
  );
  CREATE INDEX IF NOT EXISTS ix_frvr_run_vertex_iter
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex");
`;

interface Row {
  flowRunVertexResultId: string;
  iterationIndex: number | null;
  status: string;
  componentId: string;
  eventSeq: string;
  inputPayload: Record<string, unknown> | null;
  outputPayload: Record<string, unknown> | null;
}

let container: StartedTestContainer;
let ds: DataSource;
let flowRunId: string;

async function insertRow(row: {
  flowRunId: string;
  vertexId: string;
  iterationIndex: number | null;
  componentId?: string;
  status?: string;
  eventSeq?: string;
  inputPayload?: Record<string, unknown> | null;
  outputPayload?: Record<string, unknown> | null;
}): Promise<void> {
  await ds.query(
    `INSERT INTO "flow_run_vertex_results"
       ("flowRunId","vertexId","iterationIndex","componentId","status","eventSeq","inputPayload","outputPayload")
     VALUES ($1,$2,$3,$4,$5::frvr_status_enum,$6,$7,$8)`,
    [row.flowRunId, row.vertexId, row.iterationIndex, row.componentId ?? '', row.status ?? 'BUILDING', row.eventSeq ?? '0', row.inputPayload ? JSON.stringify(row.inputPayload) : null, row.outputPayload ? JSON.stringify(row.outputPayload) : null],
  );
}

async function rowsFor(vertexId: string): Promise<Row[]> {
  return ds.query(
    `SELECT "flowRunVertexResultId","iterationIndex","status"::text,"componentId","eventSeq"::text,"inputPayload","outputPayload"
       FROM "flow_run_vertex_results" WHERE "flowRunId" = $1 AND "vertexId" = $2
       ORDER BY "iterationIndex" NULLS FIRST`,
    [flowRunId, vertexId],
  );
}

async function runMigration(): Promise<void> {
  const qr = ds.createQueryRunner();
  await qr.connect();
  try {
    await new HealDuplicateVertexPayloadStubRows1780320000000().up(qr);
  } finally {
    await qr.release();
  }
}

beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine').withExposedPorts(5432).withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' }).withStartupTimeout(60_000).start();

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

describe('VERTEX_PAYLOAD_ROW_LOOKUP_SQL (NULL-safe iterationIndex match)', () => {
  it('a null param matches the NULL-keyed row, not a same-vertex iterationIndex=0 row', async () => {
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, componentId: 'a.b', status: 'BUILT', eventSeq: '500' });
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: 0, status: 'BUILDING' });

    const rows: Array<{ flowRunVertexResultId: string }> = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v1', null]);
    expect(rows).toHaveLength(1);
    const nullRow = (await rowsFor('v1')).find((r) => r.iterationIndex === null)!;
    expect(rows[0].flowRunVertexResultId).toBe(nullRow.flowRunVertexResultId);
  });

  it('a null param returns nothing when only an iterationIndex=0 row exists (0 is NOT NULL)', async () => {
    await insertRow({ flowRunId, vertexId: 'v-zero-only', iterationIndex: 0 });
    const rows: unknown[] = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v-zero-only', null]);
    expect(rows).toHaveLength(0);
  });

  it('a numeric param matches only the exact loop-iteration row', async () => {
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: null, status: 'BUILT' });
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: 0, status: 'BUILT' });
    await insertRow({ flowRunId, vertexId: 'v-loop', iterationIndex: 2, status: 'BUILT' });

    const two: Array<{ flowRunVertexResultId: string }> = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v-loop', 2]);
    expect(two).toHaveLength(1);
    const iter2 = (await rowsFor('v-loop')).find((r) => r.iterationIndex === 2)!;
    expect(two[0].flowRunVertexResultId).toBe(iter2.flowRunVertexResultId);

    const zero: Array<{ flowRunVertexResultId: string }> = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v-loop', 0]);
    const iter0 = (await rowsFor('v-loop')).find((r) => r.iterationIndex === 0)!;
    expect(zero[0].flowRunVertexResultId).toBe(iter0.flowRunVertexResultId);
  });
});

describe('VERTEX_PAYLOAD_ROW_LOOKUP_SQL (duplicate-row tie-break)', () => {
  // `flow_run_vertex_results` is RANGE-partitioned on createdAt and has no
  // unique constraint on (flowRunId, vertexId, iterationIndex), so a genuine
  // race between the run-events consumer and the payload HTTP path (both
  // SELECT-miss, both INSERT) leaves duplicate rows. The READ path
  // (VERTEX_PAYLOAD_READ_ROW_SQL) already tie-breaks those deterministically;
  // the WRITE path must break the tie the SAME way, or the two disagree about
  // which row is authoritative and a later payload lands on the wrong one.
  it('picks the payload-bearing duplicate, so a second payload POST cannot split input/output across rows', async () => {
    //   A: consumer row — real eventSeq, no payloads
    //   B: payload stub — eventSeq 0, carries inputPayload
    await insertRow({ flowRunId, vertexId: 'v-dup', iterationIndex: null, componentId: 'sftp.sftp_upload', status: 'FAILED', eventSeq: '900' });
    await insertRow({ flowRunId, vertexId: 'v-dup', iterationIndex: null, status: 'BUILDING', eventSeq: '0', inputPayload: { host: 'sftp.example.com' } });

    const picked: Array<{ flowRunVertexResultId: string }> = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v-dup', null]);
    expect(picked).toHaveLength(1);

    // The UPDATE branch of upsertPayload: a second POST carrying outputPayload
    // writes to whichever row the lookup returned.
    await ds.query(`UPDATE "flow_run_vertex_results" SET "outputPayload" = $2 WHERE "flowRunVertexResultId" = $1`, [picked[0].flowRunVertexResultId, JSON.stringify({ bytesWritten: 42 })]);

    // Both payloads must converge on ONE row. Splitting them across rows is
    // unrecoverable downstream: findPayload returns a single row, so the
    // inputPayload on the losing row is silently reported as null.
    const merged = (await rowsFor('v-dup')).filter((r) => r.inputPayload !== null && r.outputPayload !== null);
    expect(merged).toHaveLength(1);
    expect(merged[0].inputPayload).toEqual({ host: 'sftp.example.com' });
    expect(merged[0].outputPayload).toEqual({ bytesWritten: 42 });
  });

  it('breaks a payload-bearing tie by the higher eventSeq — the read path ordering, verbatim', async () => {
    await insertRow({ flowRunId, vertexId: 'v-tie', iterationIndex: null, eventSeq: '10', inputPayload: { which: 'older' } });
    await insertRow({ flowRunId, vertexId: 'v-tie', iterationIndex: null, eventSeq: '900', inputPayload: { which: 'newer' } });

    const picked: Array<{ flowRunVertexResultId: string }> = await ds.query(VERTEX_PAYLOAD_ROW_LOOKUP_SQL, [flowRunId, 'v-tie', null]);
    const newer = (await rowsFor('v-tie')).find((r) => r.eventSeq === '900')!;
    expect(picked[0].flowRunVertexResultId).toBe(newer.flowRunVertexResultId);
  });
});

describe('HealDuplicateVertexPayloadStubRows migration', () => {
  it('merges stub payloads onto the NULL-keyed sibling and deletes the stub (one row remains)', async () => {
    // The real-world shape: consumer wrote the NULL-keyed terminal row with NULL
    // payloads; the payload endpoint wrote a stub (iter 0) carrying the payloads.
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, componentId: 'sftp.sftp_upload', status: 'FAILED', eventSeq: '900' });
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: 0, status: 'BUILDING', eventSeq: '0', inputPayload: { host: 'sftp.example.com' }, outputPayload: null });

    await runMigration();

    const rows = await rowsFor('v1');
    expect(rows).toHaveLength(1);
    expect(rows[0].iterationIndex).toBeNull();
    expect(rows[0].status).toBe('FAILED');
    expect(rows[0].componentId).toBe('sftp.sftp_upload');
    expect(rows[0].inputPayload).toEqual({ host: 'sftp.example.com' });
    expect(rows[0].outputPayload).toBeNull();
  });

  it('does not clobber a sibling payload that is already set (per-column COALESCE)', async () => {
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: null, componentId: 'a.b', status: 'BUILT', eventSeq: '900', inputPayload: { real: true }, outputPayload: null });
    await insertRow({ flowRunId, vertexId: 'v1', iterationIndex: 0, status: 'BUILDING', inputPayload: { stub: true }, outputPayload: { out: 1 } });

    await runMigration();

    const rows = await rowsFor('v1');
    expect(rows).toHaveLength(1);
    expect(rows[0].inputPayload).toEqual({ real: true }); // sibling's own value kept
    expect(rows[0].outputPayload).toEqual({ out: 1 }); // NULL sibling column filled from stub
  });

  it('re-keys an orphan stub (no NULL-keyed sibling) to iterationIndex = NULL', async () => {
    await insertRow({ flowRunId, vertexId: 'v-orphan', iterationIndex: 0, status: 'BUILDING', eventSeq: '0', inputPayload: { a: 1 } });

    await runMigration();

    const rows = await rowsFor('v-orphan');
    expect(rows).toHaveLength(1);
    expect(rows[0].iterationIndex).toBeNull();
    expect(rows[0].inputPayload).toEqual({ a: 1 });
  });

  it('leaves a genuine loop iteration-0 row (real componentId + eventSeq) untouched', async () => {
    // NOT a stub: componentId is non-empty and eventSeq > 0, so it must survive.
    await insertRow({ flowRunId, vertexId: 'v-real-loop', iterationIndex: 0, componentId: 'a.b', status: 'BUILT', eventSeq: '42' });

    await runMigration();

    const rows = await rowsFor('v-real-loop');
    expect(rows).toHaveLength(1);
    expect(rows[0].iterationIndex).toBe(0);
    expect(rows[0].componentId).toBe('a.b');
  });
});
