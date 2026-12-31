import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource, type QueryRunner } from 'typeorm';
import { migrateDatabase } from '../../test/helpers/migrateDatabase.js';
import { cancelWaitingRunsOfDeletedFlows } from '../runs/services/runsOfDeletedFlows.js';
import { CreateRunnerV1Functions1781570000000 } from './1781570000000-CreateRunnerV1Functions.js';

interface Claimed {
  flowRunId: string;
  organizationId: string;
  priorityTier: string;
  attempt: number;
  enqueueNonce: string;
}
interface NewRun {
  tier?: string;
  steps?: string[] | null;
  attempt?: number;
  /** Seconds since it was queued. */
  ago?: number;
  /** Seconds until its next attempt. */
  retryIn?: number;
  agent?: string;
}

/** The functions of the workers and of the reaper, on real connections with the rights of these roles. In a database of its own. */
describe('runner_v1 (real DB)', () => {
  const database = `kfsvc_runnerv1_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  let adminDs: DataSource;
  /** As svc. */
  let ds: DataSource;
  /** One connection each. */
  let worker: QueryRunner;
  let reaper: QueryRunner;
  const open: QueryRunner[] = [];

  const connect = async (role: 'kf_runner' | 'kf_reaper'): Promise<QueryRunner> => {
    const connection = ds.createQueryRunner();
    open.push(connection);
    await connection.query(`SET ROLE ${role}`);
    return connection;
  };
  const on = async <T>(connection: Pick<QueryRunner, 'query'>, call: string, values: unknown[] = []): Promise<T> => ((await connection.query(`SELECT runner_v1.${call} AS x`, values)) as Array<{ x: T }>)[0].x;
  const one = async <T>(sql: string, values: unknown[] = []): Promise<T> => (await ds.query<Array<{ x: T }>>(sql, values))[0]?.x;

  const newOrganization = (limit = 5, isActive = true) => one<string>(`INSERT INTO organizations (name, slug, "runsMaxConcurrent", "isActive") VALUES ('runs', gen_random_uuid(), $1, $2) RETURNING "organizationId" AS x`, [limit, isActive]);
  const newFlow = (organizationId: string) => one<string>(`INSERT INTO flows ("organizationId", name) VALUES ($1, 'runs') RETURNING "flowId" AS x`, [organizationId]);
  const newRun = async (flowId: string, { tier = 'DEFAULT', steps = ['a@1'], attempt = 1, ago = 0, retryIn, agent }: NewRun = {}) =>
    one<string>(
      `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "enqueueNonce", "stepSetId", attempt, "enqueuedAt", "retryAvailableAt", "executionTargetAgentId")
       SELECT "organizationId", "flowId", 'QUEUED', 'API', $2, '{"nodes": []}', gen_random_uuid(), CASE WHEN $3::text[] IS NOT NULL THEN runner_v1.step_set($3) END, $4, now() - make_interval(secs => $5), now() + make_interval(secs => $6), $7
         FROM flows WHERE "flowId" = $1 RETURNING "flowRunId" AS x`,
      [flowId, tier, steps, attempt, ago, retryIn ?? null, agent ?? null],
    );
  const register = (connection = worker, id = 'w', { tiers = ['HIGH', 'DEFAULT', 'LOW'], steps = ['a@1', 'b@1'] } = {}) => on(connection, 'register_worker($1, $2, $3)', [id, tiers, steps]);
  const claim = (connection = worker, id = 'w') => on<Claimed | null>(connection, `claim_next_run($1, 'v', 'i', $2)`, [id, randomUUID()]);
  const claimed = async (): Promise<Claimed> => {
    const run = await claim();
    if (!run) throw new Error('nothing was claimed');
    return run;
  };
  const row = async (flowRunId: string) => (await ds.query<Array<Record<string, unknown>>>(`SELECT * FROM flow_runs WHERE "flowRunId" = $1`, [flowRunId]))[0];
  const lastAttempt = async (flowRunId: string) => ((await row(flowRunId)).computeAttempts as Array<Record<string, unknown>>).at(-1);
  /** The worker gave its last sign of life so many seconds ago. */
  const silence = (flowRunId: string, seconds: number) => ds.query(`UPDATE flow_runs SET "heartbeatAt" = now() - make_interval(secs => $2) WHERE "flowRunId" = $1`, [flowRunId, seconds]);

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...at, database, extra: { max: 40 } }).initialize();
    worker = await connect('kf_runner');
    reaper = await connect('kf_reaper');
  }, 180_000);
  beforeEach(async () => {
    await ds.query(`TRUNCATE flow_runs, flows, organizations, runner_v1.workers, runner_v1.step_sets CASCADE`);
    await register();
  });
  afterAll(async () => {
    for (const connection of open) {
      await connection.query('RESET ROLE').catch(() => undefined);
      await connection.release();
    }
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  describe('rights', () => {
    it('neither role can use a table', async () => {
      const tables = await ds.query<Array<{ name: string }>>(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('public', 'runner_v1')`);
      expect(tables.length).toBeGreaterThan(50);
      const allowed = await ds.query<unknown[]>(
        `SELECT t.name, r.role, p.privilege FROM unnest($1::text[]) t(name), unnest('{kf_runner,kf_reaper}'::text[]) r(role), unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE}'::text[]) p(privilege)
          WHERE has_table_privilege(r.role, t.name, p.privilege)`,
        [tables.map((t) => t.name)],
      );
      expect(allowed).toEqual([]);
      await expect(worker.query('SELECT 1 FROM public.flow_runs')).rejects.toThrow(/permission denied/);
      await expect(reaper.query('SELECT 1 FROM public.flow_runs')).rejects.toThrow(/permission denied/);
    });

    it('each role has its functions and no others', async () => {
      const of = async (role: string) => (await ds.query<Array<{ f: string }>>(`SELECT proname AS f FROM pg_proc WHERE pronamespace = 'runner_v1'::regnamespace AND has_function_privilege($1, oid, 'EXECUTE') ORDER BY 1`, [role])).map((r) => r.f);
      const [runner, reaps] = [await of('kf_runner'), await of('kf_reaper')];
      expect(reaps).toEqual(['count_waiting_by_tier', 'find_stale_running', 'find_unserviceable_runs', 'revalidate_and_fail', 'revalidate_and_retry']);
      expect(runner.filter((f) => reaps.includes(f))).toEqual([]);
      for (const inner of ['step_set', 'startable_run', 'has_room', 'claim_of']) expect(runner).not.toContain(inner);
      await expect(on(worker, 'find_stale_running(1)')).rejects.toThrow(/permission denied/);
    });

    it('a temporary table does not take the place of a real one', async () => {
      const connection = await connect('kf_runner');
      const nonce = randomUUID();
      await connection.query('RESET ROLE');
      await connection.query('CREATE TEMP TABLE flow_runs (LIKE public.flow_runs INCLUDING DEFAULTS)');
      await connection.query('CREATE TEMP TABLE organizations (LIKE public.organizations INCLUDING DEFAULTS)');
      await connection.query('GRANT ALL ON pg_temp.flow_runs, pg_temp.organizations TO kf_runner');
      await connection.query('SET ROLE kf_runner');
      const [orgId, runId] = [randomUUID(), randomUUID()];
      await connection.query(`INSERT INTO organizations ("organizationId", name, slug, "isActive", "runsMaxConcurrent") SELECT $1, 'x', 'x', true, 5`, [orgId]);
      await connection.query(`INSERT INTO flow_runs ("flowRunId", "organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "enqueueNonce", "enqueuedAt") VALUES ($1, $2, $1, 'RUNNING', 'API', 'LOW', '{}', $3, now())`, [
        runId,
        orgId,
        nonce,
      ]);
      expect(await on(connection, 'heartbeat($1, $2)', [runId, nonce])).toBe(false);
      expect(await on(connection, 'get_run_for_execution($1, $2)', [runId, nonce])).toBeNull();
      const unsafe = await ds.query<unknown[]>(`SELECT proname FROM pg_proc WHERE pronamespace = 'runner_v1'::regnamespace AND NOT 'search_path=pg_catalog, public, pg_temp' = ANY(coalesce(proconfig, '{}'))`);
      expect(unsafe).toEqual([]);
    });
  });

  describe('the nonce', () => {
    it('only with that of a claim can a run be read or written, and never without', async () => {
      const organizationId = await newOrganization();
      const id = await newRun(await newFlow(organizationId));
      const waiting = (await row(id)).enqueueNonce;
      const run = await claimed();
      expect(run).toMatchObject({ flowRunId: id, organizationId, priorityTier: 'DEFAULT', attempt: 1 });
      expect(run.enqueueNonce).not.toBe(waiting);

      const secret = await one<string>(`INSERT INTO secret_refs ("organizationId", name, kind, "vaultPath") VALUES ($1, 's', enum_first(NULL::secret_kind_enum), 'path') RETURNING "secretRefId" AS x`, [organizationId]);
      const others = await one<string>(`INSERT INTO secret_refs ("organizationId", name, kind, "vaultPath") VALUES ($1, 's', enum_first(NULL::secret_kind_enum), 'other') RETURNING "secretRefId" AS x`, [await newOrganization()]);
      const secrets = (nonce: unknown) => worker.query('SELECT * FROM runner_v1.get_secret_refs($1, $2, $3)', [id, nonce, [secret, others]]) as Promise<Array<{ vaultPath: string }>>;

      for (const wrong of [null, waiting, randomUUID()]) {
        expect(await on(worker, 'get_run_for_execution($1, $2)', [id, wrong])).toBeNull();
        expect(await secrets(wrong)).toEqual([]);
        expect(await on(worker, 'times_lost($1, $2)', [id, wrong]).catch(() => null)).toBeNull();
        expect(await on(worker, 'heartbeat($1, $2)', [id, wrong])).toBe(false);
        expect(await on(worker, 'record_first_write($1, $2, false)', [id, wrong])).toBe(false);
        expect(await on(worker, 'record_stop($1, $2)', [[id], [wrong]])).toBe(0);
        expect(await on(worker, `persist_vertex_config_hashes($1, $2, '{}')`, [id, wrong])).toBe(false);
        expect(await on(worker, `finish_run($1, $2, 'SUCCEEDED', null, null)`, [id, wrong])).toBeNull();
        expect(await on(worker, 'reset_for_retry($1, $2, null, 0, 0)', [id, wrong])).toBeNull();
        expect(await on(worker, 'give_back_run($1, $2, false)', [id, wrong])).toBe(false);
      }
      expect(await row(id)).toMatchObject({ status: 'RUNNING', workerId: 'w', enqueueNonce: run.enqueueNonce, unwrittenNonce: run.enqueueNonce, stoppedNonce: null, wroteNonce: null });

      const loaded = await on<Record<string, unknown>>(worker, 'get_run_for_execution($1, $2)', [id, run.enqueueNonce]);
      expect(loaded).toMatchObject({ flowRunId: id, flowSnapshot: { nodes: [] }, inputs: {}, organizationIsActive: true, maxRetries: 3 });
      expect((await secrets(run.enqueueNonce)).map((s) => s.vaultPath)).toEqual(['path']);
      expect(await on(worker, 'heartbeat($1, $2)', [id, run.enqueueNonce])).toBe(true);
    });

    it('that of a run put back or ended is worth nothing', async () => {
      const id = await newRun(await newFlow(await newOrganization()));
      const first = await claimed();
      expect(await on(worker, 'give_back_run($1, $2, false)', [id, first.enqueueNonce])).toBe(true);
      expect(await on(worker, 'heartbeat($1, $2)', [id, first.enqueueNonce])).toBe(false);
      const second = await claimed();
      expect(await on(worker, `finish_run($1, $2, 'FAILED', null, '{}')`, [id, first.enqueueNonce])).toBeNull();
      expect(await on(worker, `finish_run($1, $2, 'SUCCEEDED', '{"a": 1}', null)`, [id, second.enqueueNonce])).toMatchObject({ organizationId: second.organizationId });
      expect(await on(worker, `finish_run($1, $2, 'FAILED', null, '{}')`, [id, second.enqueueNonce])).toBeNull();
      expect(await on(worker, 'reset_for_retry($1, $2, null, 0, 0)', [id, second.enqueueNonce])).toBeNull();
      expect(await row(id)).toMatchObject({ status: 'SUCCEEDED', result: { a: 1 } });
    });

    it('the reaper gets to see none', async () => {
      const id = await newRun(await newFlow(await newOrganization()));
      const { enqueueNonce } = await claimed();
      await silence(id, 100);
      const found = (await reaper.query('SELECT * FROM runner_v1.find_stale_running(60)')) as unknown[];
      expect(found).toEqual([expect.objectContaining({ flowRunId: id, attempt: 1, maxRetries: 3, autoRetry: true })]);
      expect(JSON.stringify(found)).not.toContain(enqueueNonce);
    });
  });

  describe('the claim', () => {
    it('takes only runs whose steps the worker knows, also behind many others', async () => {
      const flow = await newFlow(await newOrganization());
      for (let i = 0; i < 12; i++) await newRun(flow, { steps: ['a@1', 'c@1'], ago: 100 });
      await newRun(flow, { steps: ['a@2'], ago: 100 });
      await newRun(flow, { steps: null, ago: 100 });
      expect(await claim()).toBeNull();
      const known = await newRun(flow, { steps: ['b@1', 'a@1', 'b@1'] });
      expect((await claimed()).flowRunId).toBe(known);
      await register(worker, 'w', { steps: ['a@1', 'c@1'] });
      expect(await claim()).not.toBeNull();
    });

    it('needs a worker that has registered', async () => {
      await expect(claim(worker, 'nobody')).rejects.toMatchObject({ code: 'KF002' });
      expect(await on(worker, `beat_worker('nobody')`)).toBe(false);
      expect(await on(worker, `beat_worker('w')`)).toBe(true);
    });

    it('leaves what is not due, is for an agent, of a suspended organization or of a deleted flow', async () => {
      const organizationId = await newOrganization(20);
      const flow = await newFlow(organizationId);
      await newRun(flow, { retryIn: 60, ago: 100 });
      await newRun(flow, { agent: randomUUID(), ago: 100 });
      const deleted = await newFlow(organizationId);
      for (let i = 0; i < 12; i++) await newRun(deleted, { ago: 100, attempt: 1 + (i % 2) });
      await ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [deleted]);
      const suspended = await newFlow(await newOrganization(5, false));
      for (let i = 0; i < 12; i++) await newRun(suspended, { ago: 100 });
      expect(await claim()).toBeNull();

      const [again, due] = [await newRun(suspended, { attempt: 2 }), await newRun(flow, { retryIn: -1 })];
      expect([(await claimed()).flowRunId, (await claimed()).flowRunId].sort()).toEqual([again, due].sort());
      expect(await claim()).toBeNull();

      // svc cancels all those that no worker takes because their flow is gone.
      expect(await cancelWaitingRunsOfDeletedFlows(ds.manager)).toHaveLength(12);
    });

    it('goes around the organizations, and within one takes first what is due the longest', async () => {
      const flows = await Promise.all([1, 2, 3].map(async () => newFlow(await newOrganization(50))));
      for (let i = 0; i < 30; i++) await newRun(flows[0], { ago: 1000 - i });
      for (const flow of flows.slice(1)) for (let i = 0; i < 3; i++) await newRun(flow, { ago: i });
      const runs: Claimed[] = [];
      for (let i = 0; i < 9; i++) runs.push(await claimed());
      const per = [...new Set(runs.map((r) => r.organizationId))].map((id) => runs.filter((r) => r.organizationId === id));
      expect(per.map((r) => r.length)).toEqual([3, 3, 3]);
      for (const ofOne of per) {
        const queued = (await Promise.all(ofOne.map((r) => row(r.flowRunId)))).map((r) => (r.enqueuedAt as Date).getTime());
        expect(queued).toEqual([...queued].sort((a, b) => a - b));
      }
    });

    it('HIGH first, but every tier has a share', async () => {
      const flow = await newFlow(await newOrganization(100));
      for (let i = 0; i < 20; i++) for (const tier of ['HIGH', 'DEFAULT', 'LOW']) await newRun(flow, { tier });
      const tiers: string[] = [];
      for (let i = 0; i < 20; i++) tiers.push((await claimed()).priorityTier);
      const count = (tier: string) => tiers.filter((t) => t === tier).length;
      expect([count('HIGH'), count('DEFAULT'), count('LOW')]).toEqual([16, 2, 2]);
      expect(tiers[0]).toBe('HIGH');
      await register(worker, 'low', { tiers: ['LOW'] });
      expect((await claim(worker, 'low'))?.priorityTier).toBe('LOW');
    });

    it('reads few rows to find that nothing waits in a tier, however many wait in another', async () => {
      await ds.query(`INSERT INTO organizations (name, slug) SELECT 'runs', gen_random_uuid() FROM generate_series(1, 500)`);
      await ds.query(`INSERT INTO flows ("organizationId", name) SELECT "organizationId", 'runs' FROM organizations`);
      await ds.query(
        `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "stepSetId")
         SELECT "organizationId", "flowId", 'QUEUED', 'API', 'LOW', '{}', runner_v1.step_set('{a@1}') FROM flows, generate_series(1, 20)`,
      );
      await ds.query('ANALYZE flow_runs');
      await register(worker, 'high', { tiers: ['HIGH', 'DEFAULT'] });
      const connection = ds.createQueryRunner();
      await connection.startTransaction();
      // From the sixth time on Postgres plans without knowing the tier, and that was the bad plan.
      for (let i = 0; i < 10; i++) expect(await on(connection, `claim_next_run('high', 'v', 'i', $1)`, [randomUUID()])).toBeNull();
      const [{ x }] = (await connection.query(`SELECT sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int AS x FROM pg_stat_xact_user_tables WHERE relname LIKE 'flow_runs%'`)) as Array<{ x: number }>;
      await connection.rollbackTransaction();
      await connection.release();
      expect(x).toBeLessThan(100);
    });

    it('many at once: no run twice, no organization over its limit, and none has to wait in vain', async () => {
      const limits = new Map<string, number>();
      for (const limit of [1, 2, 7]) {
        const organizationId = await newOrganization(limit);
        limits.set(organizationId, limit);
        const flow = await newFlow(organizationId);
        for (let i = 0; i < 12; i++) await newRun(flow);
      }
      const workers = await Promise.all(Array.from({ length: 20 }, () => connect('kf_runner')));
      await Promise.all(workers.map((connection, i) => register(connection, `w${i}`)));
      const runs = (await Promise.all(workers.map((connection, i) => claim(connection, `w${i}`)))).filter((r) => r !== null);
      expect(new Set(runs.map((r) => r.flowRunId)).size).toBe(10);
      expect(runs).toHaveLength(10);
      for (const [organizationId, limit] of limits) expect(runs.filter((r) => r.organizationId === organizationId)).toHaveLength(limit);
      expect(await one<number>(`SELECT count(*)::int AS x FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).toBe(0);
    });

    it('waits for the only organization while another worker claims in it', async () => {
      const flow = await newFlow(await newOrganization());
      const ids = [await newRun(flow, { ago: 2 }), await newRun(flow, { ago: 1 })];
      const other = await connect('kf_runner');
      await register(other, 'other');
      await other.startTransaction();
      const first = await claim(other, 'other');
      const second = claim();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await other.commitTransaction();
      expect([first?.flowRunId, (await second)?.flowRunId]).toEqual(ids);
    });

    it('holds no lock of an organization in which it found nothing after all', async () => {
      const organizationId = await newOrganization();
      const connection = ds.createQueryRunner();
      await connection.startTransaction();
      expect(await on(connection, `claim_of($1, 'DEFAULT', '{"a@1": true}', false, 'w', 'v', 'i', 'n')`, [organizationId])).toBeNull();
      const [{ x }] = (await connection.query(`SELECT count(*)::int AS x FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`)) as Array<{ x: number }>;
      await connection.rollbackTransaction();
      await connection.release();
      expect(x).toBe(0);
    });

    it('a connection that ends in the middle leaves the run in the queue', async () => {
      const id = await newRun(await newFlow(await newOrganization()));
      const dying = await new DataSource({ ...at, database }).initialize();
      const connection = dying.createQueryRunner();
      await connection.startTransaction();
      expect((await on<Claimed>(connection, `claim_next_run('w', 'v', 'i', $1)`, [randomUUID()])).flowRunId).toBe(id);
      const [{ pid }] = (await connection.query('SELECT pg_backend_pid() AS pid')) as Array<{ pid: number }>;
      const ended = connection.query('SELECT pg_sleep(10)').catch(() => undefined);
      await ds.query('SELECT pg_terminate_backend($1)', [pid]);
      await ended;
      await connection.release().catch(() => undefined);
      await dying.destroy().catch(() => undefined);
      expect((await claimed()).flowRunId).toBe(id);
    });

    it('tells again what it answered, when the answer was lost', async () => {
      await newRun(await newFlow(await newOrganization()));
      const run = await claimed();
      expect(await on(worker, `claimed_run('w', $1)`, [run.enqueueNonce])).toEqual(run);
      expect(await on(worker, `claimed_run('w', $1)`, [randomUUID()])).toBeNull();
      expect(await on(worker, `claimed_run('other', $1)`, [run.enqueueNonce])).toBeNull();
    });

    it('refuses a transaction that would count with old numbers', async () => {
      const connection = await connect('kf_runner');
      await connection.startTransaction('REPEATABLE READ');
      await expect(claim(connection)).rejects.toThrow(/READ COMMITTED/);
      await connection.rollbackTransaction();
    });
  });

  describe('the end of an attempt, and what the charge makes of it', () => {
    let id: string;
    let nonce: string;
    beforeEach(async () => {
      id = await newRun(await newFlow(await newOrganization()));
      nonce = (await claimed()).enqueueNonce;
      await ds.query(`UPDATE flow_runs SET "startedAt" = now() - interval '60 seconds', "computeAttempts" = jsonb_set("computeAttempts", '{-1,start}', to_jsonb((extract(epoch FROM now()) * 1000)::bigint - 60000)) WHERE "flowRunId" = $1`, [id]);
    });

    it('ends when the worker says, however late the write', async () => {
      await on(worker, `finish_run($1, $2, 'SUCCEEDED', '{}', null, 20000)`, [id, nonce]);
      const entry = await lastAttempt(id);
      expect(entry).not.toHaveProperty('lost');
      expect(Math.round((entry?.ms as number) / 1000)).toBe(40);
      await expect(on(worker, `finish_run($1, $2, 'QUEUED', null, null)`, [id, nonce])).rejects.toThrow(/can't end as QUEUED/);
    });

    it('the next attempt: later, with the outputs kept and the time they took', async () => {
      expect(await on(worker, `reset_for_retry($1, $2, '{"v": 1}', 30000, 5000)`, [id, nonce])).toBe(2);
      const run = await row(id);
      expect(run).toMatchObject({ status: 'QUEUED', attempt: 2, seedOutputs: { v: 1 }, keptComputeMs: null, startedAt: null });
      expect(Math.round(((run.retryAvailableAt as Date).getTime() - Date.now()) / 1000)).toBeGreaterThan(20);
      const entry = await lastAttempt(id);
      expect(entry).toMatchObject({ attempt: 1, kept: 5000 });
      expect(entry).not.toHaveProperty('lost');
      await ds.query(`UPDATE flow_runs SET "retryAvailableAt" = now() WHERE "flowRunId" = $1`, [id]);
      const next = await claimed();
      expect(next.attempt).toBe(2);
      await on(worker, 'reset_for_retry($1, $2, null, 0, 0)', [id, next.enqueueNonce]);
      expect(await row(id)).toMatchObject({ seedOutputs: { v: 1 }, retryAvailableAt: null });
    });

    it('stopped: given back it is the same attempt, and free', async () => {
      expect(await on(worker, 'record_stop($1, $2)', [[id], [nonce]])).toBe(1);
      expect(await on(worker, 'give_back_run($1, $2, false)', [id, nonce])).toBe(true);
      expect(await row(id)).toMatchObject({ status: 'QUEUED', attempt: 1, unwrittenNonce: null });
      expect(await lastAttempt(id)).toMatchObject({ lost: true, stopped: true, free: true });
      const next = await claimed();
      expect(await on(worker, 'times_lost($1, $2)', [id, next.enqueueNonce])).toBe(1);
      expect(await on(worker, 'give_back_run($1, $2, true)', [id, next.enqueueNonce])).toBe(true);
      expect((await row(id)).attempt).toBe(2);
    });

    it('is not given back once it has written, but may be after a harmless write', async () => {
      expect(await on(worker, 'record_first_write($1, $2, true)', [id, nonce])).toBe(true);
      expect(await row(id)).toMatchObject({ unwrittenNonce: nonce, wroteNonce: nonce });
      expect(await on(worker, 'record_first_write($1, $2, false)', [id, nonce])).toBe(true);
      expect((await row(id)).unwrittenNonce).toBeNull();
      expect(await on(worker, 'give_back_run($1, $2, false)', [id, nonce])).toBe(false);
    });

    it('lost: repeated if it wrote nothing, else failed', async () => {
      expect(await on(reaper, 'revalidate_and_retry($1, 60)', [id])).toBe('not-lost');
      expect(await on(reaper, 'revalidate_and_fail($1, 60)', [id])).toBeNull();
      await silence(id, 100);
      expect(await on(reaper, 'revalidate_and_retry($1, 60)', [id])).toBe('retried');
      expect(await row(id)).toMatchObject({ status: 'QUEUED', attempt: 2, unwrittenNonce: null });
      expect(await lastAttempt(id)).toMatchObject({ lost: true });

      const next = await claimed();
      await on(worker, 'record_first_write($1, $2, false)', [id, next.enqueueNonce]);
      await silence(id, 100);
      expect(await on(reaper, 'revalidate_and_retry($1, 60)', [id])).toBe('may-have-written');
      expect(await on(reaper, 'revalidate_and_fail($1, 60)', [id])).toMatchObject({ flowName: 'runs', error: { type: 'worker_lost' } });
      const run = await row(id);
      expect(run.status).toBe('FAILED');
      expect(run.error).not.toHaveProperty('details');
      expect(await lastAttempt(id)).toMatchObject({ lost: true, wrote: true });
      expect(await on(reaper, 'revalidate_and_fail($1, 60)', [id])).toBeNull();
    });
  });

  it('counts as waiting only what another worker would help', async () => {
    const waiting = async () => Object.fromEntries(((await reaper.query('SELECT * FROM runner_v1.count_waiting_by_tier()')) as Array<{ tier: string; waiting: number }>).map((r) => [r.tier, r.waiting]));
    expect(await waiting()).toEqual({ HIGH: 0, DEFAULT: 0, LOW: 0 });
    const flow = await newFlow(await newOrganization(5));
    for (let i = 0; i < 3; i++) for (const tier of ['HIGH', 'DEFAULT', 'LOW']) await newRun(flow, { tier });
    await newRun(flow, { tier: 'HIGH', retryIn: 60 });
    const suspended = await newFlow(await newOrganization(5, false));
    await newRun(suspended, { tier: 'LOW' });
    await newRun(suspended, { tier: 'LOW', attempt: 2 });
    expect(await waiting()).toEqual({ HIGH: 3, DEFAULT: 2, LOW: 1 });
    await register(worker, 'high', { tiers: ['HIGH'] });
    await claim(worker, 'high');
    expect(await waiting()).toEqual({ HIGH: 2, DEFAULT: 2, LOW: 1 });
  });

  it('finds runs that no living worker can start', async () => {
    const flow = await newFlow(await newOrganization());
    const missing = async () => ((await reaper.query('SELECT * FROM runner_v1.find_unserviceable_runs(60, 30)')) as Array<{ flowRunId: string; missingSteps: string[] | null }>).map((r) => [r.flowRunId, r.missingSteps]);
    await newRun(flow, { ago: 100 });
    await newRun(flow, { ago: 1, steps: ['new@1'] });
    const [unknown, without] = [await newRun(flow, { ago: 100, steps: ['a@1', 'new@1'] }), await newRun(flow, { ago: 100, steps: null })];
    expect(await missing()).toEqual([
      [unknown, ['new@1']],
      [without, null],
    ]);
    await register(worker, 'knows', { steps: ['a@1', 'new@1'] });
    expect(await missing()).toEqual([[without, null]]);
    await ds.query(`UPDATE runner_v1.workers SET "heartbeatAt" = now() - interval '2 minutes'`);
    expect(await missing()).toHaveLength(3);
  });

  it('can be undone and made again', async () => {
    const connection = ds.createQueryRunner();
    const migration = new CreateRunnerV1Functions1781570000000();
    await migration.down(connection);
    expect(await one(`SELECT to_regnamespace('runner_v1') AS x`)).toBeNull();
    await migration.up(connection);
    await migration.up(connection);
    await connection.release();
    await register();
    const id = await newRun(await newFlow(await newOrganization()));
    expect((await claimed()).flowRunId).toBe(id);
  });
});
