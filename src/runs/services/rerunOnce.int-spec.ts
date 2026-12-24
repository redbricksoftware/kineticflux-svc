import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { assertNotRerun, failedRunsToRerun, lockForRerun, rerunsInPlaceOf, RunAlreadyRerunError, type RunPosition } from './rerunOnce.js';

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

  /** A rerun as svc stores it: of the run `root`, or of a rerun of that. */
  const INSERT = `INSERT INTO "flow_runs" ("organizationId", "parentFlowRunId", "rootFlowRunId", "triggeredBy", "status") VALUES ($1, $2, $2, $3, 'QUEUED')`;
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute));
  const chain = (organizationId = ORG, flowId = randomUUID()) => ({
    flowId,
    add: async (minute: number, status: string, root: string | null = null, kind = 'FULL') => {
      const id = randomUUID();
      await ds.query(`INSERT INTO "flow_runs" ("organizationId", "flowRunId", "enqueuedAt", "flowId", "status", "kind", "rootFlowRunId") VALUES ($1, $2, $3, $4, $5, $6, $7)`, [organizationId, id, at(minute), flowId, status, kind, root]);
      return id;
    },
  });

  it('says which run took the place of a failed one: not a partial run, nor one of another organization', async () => {
    const { add } = chain();
    const [rerun, partial, foreign, never] = [await add(1, 'FAILED'), await add(1, 'FAILED'), await add(1, 'FAILED'), await add(1, 'FAILED')];
    await add(2, 'FAILED', rerun);
    const newest = await add(3, 'TIMED_OUT', rerun);
    await add(2, 'SUCCEEDED', partial, 'PARTIAL');
    await chain(randomUUID()).add(2, 'SUCCEEDED', foreign);
    expect(await rerunsInPlaceOf(ds, ORG, [rerun, partial, foreign, never])).toEqual(new Map([[rerun, newest]]));
  });

  // The runs of a chain in their order, and the one that is still to be rerun.
  it.each([
    [['FAILED', 'FAILED', 'SUCCEEDED'], null],
    [['FAILED', 'SUCCEEDED', 'FAILED'], null],
    [['SUCCEEDED', 'FAILED'], null],
    [['FAILED', 'RUNNING', 'FAILED'], null],
    [['FAILED', 'QUEUED'], null],
    [['FAILED', 'CANCELLED', 'TIMED_OUT'], 2],
    [['FAILED'], 0],
  ])('of a chain %j only this one is to be rerun: %s (svc-094-05)', async (statuses, expected) => {
    const { flowId, add } = chain();
    const ids: string[] = [];
    for (const [minute, status] of statuses.entries()) ids.push(await add(minute, status, ids[0]));
    const found = await failedRunsToRerun(ds, { organizationId: ORG, flowId, since: at(0), until: at(40), limit: 10 });
    expect(found.map((r) => ids.indexOf(r.flowRunId))).toEqual(expected === null ? [] : [expected]);

    // And so says the check of a single one, with the run that did not fail.
    const failed = ids.filter((_, i) => statuses[i] === 'FAILED' || statuses[i] === 'CANCELLED' || statuses[i] === 'TIMED_OUT');
    const inPlace = await rerunsInPlaceOf(ds, ORG, failed);
    expect(failed.filter((id) => !inPlace.has(id))).toEqual(found.map((r) => r.flowRunId));
    const good = statuses.findIndex((status) => !['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(status));
    if (good >= 0) expect(new Set(inPlace.values())).toEqual(new Set([ids[good]]));
  });

  it('finds the failed runs of a flow in parts, each once: the oldest first, and none that a rerun would be refused for (svc-967-01)', async () => {
    const { flowId, add } = chain();
    const late = await add(30, 'FAILED');
    const early = await add(10, 'TIMED_OUT');
    const middle = await add(20, 'CANCELLED');
    await add(15, 'SUCCEEDED');
    await add(15, 'FAILED', null, 'PARTIAL');
    await chain().add(15, 'FAILED');
    await add(50, 'FAILED');
    const found = (after?: RunPosition) => failedRunsToRerun(ds, { organizationId: ORG, flowId, since: at(0), until: at(40), limit: 2, after });
    const next = async () => (await found()).map((r) => r.flowRunId);
    const first = await next();
    expect(first).toEqual([early, middle]);
    // Behind those that were looked at, also when nothing was made of them (svc-971-01).
    expect(await found((await found())[1])).toEqual([{ flowRunId: late, at: '2026-12-22T10:30:00.000000Z' }]);
    for (const id of first) await ds.query(INSERT, [ORG, id, 'MANUAL_RERUN']);
    expect(await next()).toEqual([late]);
  });

  it('a second request waits for the first one, and then creates nothing', async () => {
    const parent = await chain().add(1, 'FAILED');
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
