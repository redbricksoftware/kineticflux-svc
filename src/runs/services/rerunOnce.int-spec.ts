import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { assertNotRerun, rerunIdsOf, RunAlreadyRerunError } from './rerunOnce.js';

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
    await ds.query(`CREATE TABLE "flow_runs" ("organizationId" uuid, "parentFlowRunId" uuid, "triggeredBy" text)`);
  });
  afterAll(async () => {
    await ds?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await ds?.destroy();
  });

  const INSERT = `INSERT INTO "flow_runs" VALUES ($1, $2, $3)`;

  it('knows the runs that were rerun: not those of a partial run or of another organization', async () => {
    const [rerun, partial, foreign, never] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await ds.query(INSERT, [ORG, rerun, 'MANUAL_RERUN']);
    await ds.query(INSERT, [ORG, rerun, 'MANUAL_RERUN']);
    await ds.query(INSERT, [ORG, partial, 'MANUAL']);
    await ds.query(INSERT, [randomUUID(), foreign, 'MANUAL_RERUN']);
    expect(await rerunIdsOf(ds, ORG, [rerun, partial, foreign, never])).toEqual(new Set([rerun]));
  });

  it('a second request waits for the first one, and then creates nothing', async () => {
    const parent = randomUUID();
    let commitFirst!: () => void;
    const mayCommit = new Promise<void>((resolve) => (commitFirst = resolve));
    let inserted!: () => void;
    const isInserted = new Promise<void>((resolve) => (inserted = resolve));
    const rerun = (then?: () => Promise<void>) =>
      ds.transaction(async (em) => {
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
