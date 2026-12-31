import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource, type QueryRunner } from 'typeorm';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';
import { PrepareRunsForWorkers1781580000000 } from './1781580000000-PrepareRunsForWorkers.js';

/** What came to `runner_v1` when the queues of Redis went, with the rights of a worker. In a database of its own. */
describe('runner_v1: prepared runs and requests to end one (real DB)', () => {
  const database = `kfsvc_prepared_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  let adminDs: DataSource;
  /** As svc. */
  let ds: DataSource;
  let worker: QueryRunner;
  let flowId: string;

  const on = async <T>(call: string, values: unknown[] = []): Promise<T> => ((await worker.query(`SELECT runner_v1.${call} AS x`, values)) as Array<{ x: T }>)[0].x;
  const one = async <T>(sql: string, values: unknown[] = []): Promise<T> => (await ds.query<Array<{ x: T }>>(sql, values))[0]?.x;
  /** A run that the worker has claimed. */
  const claimed = async (preparedGraph: object | null = null) => {
    await ds.query(
      `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "enqueueNonce", "stepSetId", "preparedGraph")
       SELECT "organizationId", "flowId", 'QUEUED', 'API', 'DEFAULT', '{"nodes": []}', gen_random_uuid(), runner_v1.step_set('{a@1}'), $2 FROM flows WHERE "flowId" = $1`,
      [flowId, preparedGraph && JSON.stringify(preparedGraph)],
    );
    return on<{ flowRunId: string; enqueueNonce: string }>(`claim_next_run('w', 'v', 'i', $1)`, [randomUUID()]);
  };

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...at, database }).initialize();
    worker = ds.createQueryRunner();
    await worker.query('SET ROLE kf_runner');
    const organizationId = await one(`INSERT INTO organizations (name, slug, "runsMaxConcurrent", "isActive") VALUES ('p', gen_random_uuid(), 50, true) RETURNING "organizationId" AS x`);
    flowId = await one(`INSERT INTO flows ("organizationId", name) VALUES ($1, 'p') RETURNING "flowId" AS x`, [organizationId]);
    await on(`register_worker('w', '{DEFAULT}', '{a@1}', '1.2.3', 'brave-otter')`);
  }, 180_000);
  afterAll(async () => {
    await worker?.query('RESET ROLE').catch(() => undefined);
    await worker?.release();
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  it('a worker says which build it is, and stays the same worker when it registers again', async () => {
    const row = () => ds.query(`SELECT "runnerVersion", "runnerInstanceId", "startedAt" FROM runner_v1.workers WHERE "workerId" = 'w'`);
    const [before] = (await row()) as Array<Record<string, unknown>>;
    expect(before).toMatchObject({ runnerVersion: '1.2.3', runnerInstanceId: 'brave-otter' });
    await on(`register_worker('w', '{DEFAULT}', '{a@1}', '1.2.4', 'brave-otter')`);
    expect(await row()).toEqual([{ ...before, runnerVersion: '1.2.4' }]);
    await on(`register_worker('old', '{DEFAULT}', '{a@1}')`); // as before this migration
  });

  it('gives the worker the prepared graph, null when there is nothing to report', async () => {
    for (const preparedGraph of [null, { graph: { nodes: [] }, steps: [{ nodeId: 's' }] }]) {
      const { flowRunId, enqueueNonce } = await claimed(preparedGraph);
      await expect(on('get_run_for_execution($1, $2)', [flowRunId, enqueueNonce])).resolves.toMatchObject({ preparedGraph, cancelRequestedAt: null });
    }
  });

  it('a run whose end was asked for is not put back, neither for a retry nor by a worker that stops, but ended', async () => {
    const mine = await claimed();
    const run = [mine.flowRunId, mine.enqueueNonce];
    await ds.query(`UPDATE flow_runs SET "cancelRequestedAt" = now() WHERE "flowRunId" = $1`, [mine.flowRunId]);
    await expect(on('get_run_for_execution($1, $2)', run)).resolves.toMatchObject({ cancelRequestedAt: expect.any(String) as unknown });
    expect(await on('reset_for_retry($1, $2, NULL, 0, 0)', run)).toBeNull();
    expect(await on('give_back_run($1, $2, false)', run)).toBe(false);
    expect(await one('SELECT status AS x FROM flow_runs WHERE "flowRunId" = $1', [mine.flowRunId])).toBe('RUNNING');
    expect(await on(`finish_run($1, $2, 'CANCELLED', NULL, NULL, 0)`, run)).toMatchObject({ flowId });
  });

  it('puts back every other run as before', async () => {
    for (const [call, done] of [
      ['reset_for_retry($1, $2, NULL, 0, 0)', 2],
      ['give_back_run($1, $2, false)', true],
    ] as const) {
      const { flowRunId, enqueueNonce } = await claimed();
      expect(await on(call, [flowRunId, enqueueNonce])).toBe(done);
      expect(await one('SELECT status AS x FROM flow_runs WHERE "flowRunId" = $1', [flowRunId])).toBe('QUEUED');
    }
  });

  it('can be undone and made again, and the functions keep their rights', async () => {
    const definitions = () => ds.query<unknown[]>(`SELECT p.oid::regprocedure::text AS f, md5(prosrc) AS body, proacl::text AS rights FROM pg_proc p WHERE pronamespace = 'runner_v1'::regnamespace ORDER BY 1`);
    const connection = ds.createQueryRunner();
    const migration = new PrepareRunsForWorkers1781580000000();
    const now = await definitions();
    await migration.down(connection);
    expect(await definitions()).not.toEqual(now);
    await expect(on(`register_worker('w', '{DEFAULT}', '{a@1}')`)).resolves.toBe('');
    await expect(on(`register_worker('w', '{DEFAULT}', '{a@1}', 'v', 'i')`)).rejects.toThrow(/does not exist/);
    await migration.up(connection);
    await connection.release();
    expect(await definitions()).toEqual(now);
  });
});
