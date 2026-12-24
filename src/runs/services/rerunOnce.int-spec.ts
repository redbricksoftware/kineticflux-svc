import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { assertNotRerun, failedRunsToRerun, lockForRerun, newestRerunsOf, RunAlreadyRerunError, type RunPosition } from './rerunOnce.js';

/** web-916-01. A schema of its own takes the place of the real `flow_runs`, so nothing else is needed or touched. */
describe('a rerun that is to happen once (real Postgres)', () => {
  const ORG = randomUUID();
  const SCHEMA = `rerun_once_${process.pid}`;
  let ds: DataSource;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      poolSize: 3,
      extra: { options: `-c search_path=${SCHEMA}` },
    }).initialize();
    await ds.query(`CREATE SCHEMA ${SCHEMA}`);
    await ds.query(
      `CREATE TABLE "flow_runs" ("organizationId" uuid, "parentFlowRunId" uuid, "triggeredBy" text, "flowRunId" uuid DEFAULT gen_random_uuid(), "enqueuedAt" timestamptz DEFAULT clock_timestamp(), "flowId" uuid, "status" text, "kind" text DEFAULT 'FULL', "rootFlowRunId" uuid)`,
    );
  });
  afterAll(async () => {
    await ds?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await ds?.destroy();
  });

  const INSERT = `INSERT INTO "flow_runs" ("organizationId", "parentFlowRunId", "triggeredBy") VALUES ($1, $2, $3)`;

  it('knows the runs that were rerun: not those of a partial run or of another organization', async () => {
    const [rerun, partial, foreign, never] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await ds.query(INSERT, [ORG, rerun, 'MANUAL_RERUN']);
    const [{ flowRunId: newest }] = await ds.query<Array<{ flowRunId: string }>>(`${INSERT} RETURNING "flowRunId"`, [ORG, rerun, 'MANUAL_RERUN']);
    await ds.query(INSERT, [ORG, partial, 'MANUAL']);
    await ds.query(INSERT, [randomUUID(), foreign, 'MANUAL_RERUN']);
    expect(await newestRerunsOf(ds, ORG, [rerun, partial, foreign, never])).toEqual(new Map([[rerun, newest]]));
  });

  it('finds the failed runs of a flow in parts, each once: the oldest first, and none that a rerun would be refused for (svc-967-01)', async () => {
    const flowId = randomUUID();
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute));
    const add = async (minute: number, status: string, more: { kind?: string; flowId?: string } = {}) => {
      const id = randomUUID();
      await ds.query(`INSERT INTO "flow_runs" ("organizationId", "flowRunId", "enqueuedAt", "flowId", "status", "kind") VALUES ($1, $2, $3, $4, $5, $6)`, [ORG, id, at(minute), more.flowId ?? flowId, status, more.kind ?? 'FULL']);
      return id;
    };
    const late = await add(30, 'FAILED');
    const early = await add(10, 'TIMED_OUT');
    const middle = await add(20, 'CANCELLED');
    await add(15, 'SUCCEEDED');
    await add(15, 'FAILED', { kind: 'PARTIAL' });
    await add(15, 'FAILED', { flowId: randomUUID() });
    await add(50, 'FAILED');
    const found = (after?: RunPosition) => failedRunsToRerun(ds, { organizationId: ORG, flowId, since: at(0), until: at(40), limit: 2, after });
    const next = async () => (await found()).map((r) => r.flowRunId);
    const first = await next();
    expect(first).toEqual([early, middle]);
    // Behind those that were looked at, also when nothing was made of them (svc-971-01).
    expect(await found((await found())[1])).toEqual([{ flowRunId: late, at: '2026-12-22T10:30:00.000000Z' }]);
    for (const id of first) await ds.query(INSERT, [ORG, id, 'MANUAL_RERUN']);
    expect(await next()).toEqual([late]);
    await ds.query(INSERT, [ORG, late, 'MANUAL']);
    expect(await next()).toEqual([late]);
  });

  it('leaves out a run of a chain in which a later one succeeded', async () => {
    const flowId = randomUUID();
    const add = async (minute: number, status: string, root: string | null = null, kind = 'FULL') => {
      const id = randomUUID();
      const at = new Date(Date.UTC(2026, 11, 22, 10, minute));
      await ds.query(`INSERT INTO "flow_runs" ("organizationId", "flowRunId", "enqueuedAt", "flowId", "status", "kind", "rootFlowRunId") VALUES ($1, $2, $3, $4, $5, $6, $7)`, [ORG, id, at, flowId, status, kind, root]);
      return id;
    };
    const done = await add(1, 'FAILED');
    await add(2, 'FAILED', done);
    await add(3, 'SUCCEEDED', done);
    const again = await add(4, 'FAILED', done);
    const partly = await add(5, 'FAILED');
    await add(6, 'SUCCEEDED', partly, 'PARTIAL');
    const found = await failedRunsToRerun(ds, { organizationId: ORG, flowId, since: new Date(0), until: new Date(Date.UTC(2027, 0)), limit: 10 });
    expect(found.map((r) => r.flowRunId)).toEqual([again, partly]);
  });

  it('a second request waits for the first one, and then creates nothing', async () => {
    const parent = randomUUID();
    let commitFirst!: () => void;
    const mayCommit = new Promise<void>((resolve) => (commitFirst = resolve));
    let inserted!: () => void;
    const isInserted = new Promise<void>((resolve) => (inserted = resolve));
    const rerun = (then?: () => Promise<void>) =>
      ds.transaction(async (em) => {
        await lockForRerun(em, parent);
        await assertNotRerun(em, ORG, parent);
        await em.query(INSERT, [ORG, parent, 'MANUAL_RERUN']);
        await then?.();
      });
    const first = rerun(() => {
      inserted();
      return mayCommit;
    });
    await Promise.race([isInserted, first]);
    const second = rerun().catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 200));
    commitFirst();
    await first;
    expect(await second).toBeInstanceOf(RunAlreadyRerunError);
    expect(await ds.query(`SELECT count(*)::int AS n FROM "flow_runs" WHERE "parentFlowRunId" = $1`, [parent])).toEqual([{ n: 1 }]);
  });
});
