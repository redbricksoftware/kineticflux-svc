import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { type ComponentManifestDTO, type FlowGraph, FlowRun, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import { DataSource, type EntityManager } from 'typeorm';
import { ENTITIES } from '../../app.module.js';
import { MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { QueueDepthProbe } from '../../platform/queue-health/probes/queueDepth.probe.js';
import { liveWorkers } from '../../platform/health/liveWorkers.js';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import { prepareWaitingRuns } from './prepareWaitingRuns.js';
import { prepareRun, stepSetIdOf } from './preparedRun.js';
import { waitingForSteps } from './waitingForSteps.js';

const HTTP = 'kineticflux.http_request';
const live = MANIFEST_BY_ID.get(HTTP)!;
/** The catalog of a server on which this component has that version. */
const catalog = (version: number, ...others: ComponentManifestDTO[]): ReadonlyMap<string, ComponentManifestDTO> => new Map([{ ...live, version }, ...others].map((m) => [m.componentId, m]));
const [OLD, NEW] = [live.version, live.version + 1];
const graph = (version = OLD): FlowGraph => ({ nodes: [{ id: 's', type: 'component', position: { x: 0, y: 0 }, data: { componentId: HTTP, componentVersion: version, url: 'https://example.com' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });

/** Runs that wait while a component gets a new version. In a database of its own: the sweep goes over all organizations. */
describe('waiting runs (real DB)', () => {
  const database = `kfsvc_waiting_${randomUUID().replace(/-/g, '')}`.slice(0, 60);
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  let adminDs: DataSource;
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;

  const one = async <T>(sql: string, values: unknown[] = []): Promise<T> => (await ds.query<Array<{ x: T }>>(sql, values))[0]?.x;
  const soon = () => Date.now() + 20_000;
  /** Written by a server with this catalog. */
  const newRun = async (manifests = catalog(OLD), { snapshot = graph(), attempt = 1, retryIn = null as number | null, tier = 'DEFAULT', agent = null as string | null } = {}): Promise<string> => {
    const { preparedGraph, steps } = prepareRun(snapshot, null, manifests);
    return one<string>(
      `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "enqueueNonce", "stepSetId", "preparedGraph", attempt, "retryAvailableAt", "executionTargetAgentId")
       VALUES ($1, $2, 'QUEUED', 'API', $3, $4, gen_random_uuid(), $5, $6, $7, now() + make_interval(secs => $8), $9) RETURNING "flowRunId" AS x`,
      [organizationId, flowId, tier, JSON.stringify(snapshot), agent ? null : await stepSetIdOf(ds.manager, steps), preparedGraph && JSON.stringify(preparedGraph), attempt, retryIn, agent],
    );
  };
  const row = async (flowRunId: string) =>
    (
      await ds.query<Array<{ steps: string[] | null; preparedGraph: FlowRun['preparedGraph']; flowSnapshot: FlowGraph; status: string }>>(`SELECT r.*, x.steps FROM flow_runs r LEFT JOIN runner_v1.step_sets x USING ("stepSetId") WHERE "flowRunId" = $1`, [
        flowRunId,
      ])
    )[0];
  const register = (id: string, steps: string[], tiers = ['HIGH', 'DEFAULT', 'LOW']) => ds.query('SELECT runner_v1.register_worker($1, $2, $3, $4, $5)', [id, tiers, steps, '1.2.3', 'brave-otter']);
  const claim = (id: string) => one<{ flowRunId: string; enqueueNonce: string } | null>(`SELECT runner_v1.claim_next_run($1, 'v', 'i', gen_random_uuid()) AS x`, [id]);

  beforeAll(async () => {
    adminDs = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await adminDs.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database });
    ds = await new DataSource({ ...at, database, entities: ENTITIES }).initialize();
  }, 180_000);
  beforeEach(async () => {
    await ds.query(`TRUNCATE flow_runs, flows, organizations, runner_v1.workers, runner_v1.step_sets CASCADE`);
    organizationId = await one(`INSERT INTO organizations (name, slug, "runsMaxConcurrent", "isActive") VALUES ('w', gen_random_uuid(), 5, true) RETURNING "organizationId" AS x`);
    flowId = await one(`INSERT INTO flows ("organizationId", name) VALUES ($1, 'w') RETURNING "flowId" AS x`, [organizationId]);
  });
  afterAll(async () => {
    await ds?.destroy();
    await adminDs?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await adminDs?.destroy();
  }, 60_000);

  describe('prepared again after a release', () => {
    it('a run of the old version starts on a worker that knows only the new one', async () => {
      const [first, retry] = [await newRun(), await newRun(catalog(OLD), { attempt: 2, retryIn: 60, tier: 'LOW' })];
      await register('new', [`${HTTP}@${NEW}`]);
      expect(await claim('new')).toBeNull();

      const { prepared, tiers } = await prepareWaitingRuns(ds.manager, soon, catalog(NEW));
      expect({ prepared, tiers: [...tiers].sort() }).toEqual({ prepared: 2, tiers: ['DEFAULT', 'LOW'] });
      for (const id of [first, retry]) {
        const run = await row(id);
        expect(run.steps).toEqual([`${HTTP}@${NEW}`]);
        expect(run.flowSnapshot).toEqual(graph());
        expect(run.preparedGraph?.steps).toMatchObject([{ nodeId: 's', from: OLD, to: NEW }]);
      }
      expect((await claim('new'))?.flowRunId).toBe(first);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(NEW))).prepared).toBe(0);
    });

    it('two servers side by side: the old one never lowers a version, in whatever order they come', async () => {
      const [byOld, byNew] = [await newRun(catalog(OLD)), await newRun(catalog(NEW))];
      for (const version of [OLD, NEW, OLD, NEW, OLD]) await prepareWaitingRuns(ds.manager, soon, catalog(version));
      expect((await row(byOld)).steps).toEqual([`${HTTP}@${NEW}`]);
      expect((await row(byNew)).steps).toEqual([`${HTTP}@${NEW}`]);
    });

    it('one higher version is enough to leave the run alone, though another step has become older here', async () => {
      const other = { ...MANIFEST_BY_ID.get('core.delay')! };
      const both = { ...graph(), nodes: [...graph().nodes, { id: 'd', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'core.delay', componentVersion: 1 } }] };
      const id = await newRun(catalog(NEW, { ...other, version: 5 }), { snapshot: both });
      const before = await row(id);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(OLD, { ...other, version: 6 }))).prepared).toBe(0);
      expect(await row(id)).toEqual(before);
      // A component that this server does not have at all is from a newer one, too.
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(NEW + 1))).prepared).toBe(0);
    });

    it('a step that was too new for the old server is executed by the new one', async () => {
      const id = await newRun(catalog(OLD), { snapshot: graph(NEW) });
      expect(await row(id)).toMatchObject({ steps: [`${HTTP}@${NEW}`], preparedGraph: { steps: [{ status: 'newer', from: NEW, to: OLD }] } });
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(OLD))).prepared).toBe(0);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(NEW))).prepared).toBe(1);
      expect(await row(id)).toMatchObject({ steps: [`${HTTP}@${NEW}`], preparedGraph: null });
    });

    it('leaves the runs of agents and those that run, and gives steps to a run without', async () => {
      const without = await newRun();
      await ds.query(`UPDATE flow_runs SET "stepSetId" = NULL WHERE "flowRunId" = $1`, [without]);
      const agentId = await one<string>(`INSERT INTO agents ("organizationId", name) VALUES ($1, 'a') RETURNING "agentId" AS x`, [organizationId]).catch(() => null);
      const onAgent = agentId ? await newRun(catalog(OLD), { agent: agentId }) : null;
      const running = await newRun();
      await ds.query(`UPDATE flow_runs SET status = 'RUNNING' WHERE "flowRunId" = $1`, [running]);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(OLD))).prepared).toBe(1);
      expect((await row(without)).steps).toEqual([`${HTTP}@${OLD}`]);
      await prepareWaitingRuns(ds.manager, soon, catalog(NEW));
      expect((await row(running)).steps).toEqual([`${HTTP}@${OLD}`]);
      if (onAgent) expect(await row(onAgent)).toMatchObject({ steps: null, preparedGraph: null });
    });

    /** Something happens to the run between the read and the write of the sweep. */
    const meanwhile = (happens: () => Promise<unknown>): EntityManager =>
      new Proxy(ds.manager, {
        get: (target, key) =>
          key === 'query'
            ? async (sql: string, values: unknown[]): Promise<unknown> => {
                if (sql.includes('WITH changed')) await happens();
                return target.query(sql, values);
              }
            : (Reflect.get(target, key) as unknown),
      });

    it('a claim in between wins: the run is executed as the worker has read it', async () => {
      const id = await newRun();
      await register('old', [`${HTTP}@${OLD}`]);
      const { prepared } = await prepareWaitingRuns(
        meanwhile(async () => expect((await claim('old'))?.flowRunId).toBe(id)),
        soon,
        catalog(NEW),
      );
      expect(prepared).toBe(0);
      expect(await row(id)).toMatchObject({ status: 'RUNNING', steps: [`${HTTP}@${OLD}`], preparedGraph: null });
    });

    it('a claim and a retry in between: it is another attempt, and the next pass prepares it', async () => {
      const id = await newRun();
      await register('old', [`${HTTP}@${OLD}`]);
      const { prepared } = await prepareWaitingRuns(
        meanwhile(async () => {
          const run = await claim('old');
          await ds.query('SELECT runner_v1.reset_for_retry($1, $2, NULL, 0, 0)', [run!.flowRunId, run!.enqueueNonce]);
        }),
        soon,
        catalog(NEW),
      );
      expect(prepared).toBe(0);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(NEW))).prepared).toBe(1);
      expect((await row(id)).steps).toEqual([`${HTTP}@${NEW}`]);
    });

    it('a newer server in between wins', async () => {
      const id = await newRun(catalog(OLD - 1), { snapshot: graph(OLD - 1) });
      const { prepared } = await prepareWaitingRuns(
        meanwhile(() => prepareWaitingRuns(ds.manager, soon, catalog(NEW))),
        soon,
        catalog(OLD),
      );
      expect(prepared).toBe(0);
      expect((await row(id)).steps).toEqual([`${HTTP}@${NEW}`]);
    });

    it('ends when its time is over, and goes on the next time', async () => {
      for (let i = 0; i < 3; i++) await newRun();
      let looks = 0;
      const { prepared } = await prepareWaitingRuns(ds.manager, () => (looks++ < 3 ? soon() : 0), catalog(NEW));
      expect(prepared).toBe(2);
      expect((await prepareWaitingRuns(ds.manager, soon, catalog(NEW))).prepared).toBe(1);
    });
  });

  describe('why a run waits', () => {
    const reason = async (flowRunId: string) => {
      const run = await ds.getRepository(FlowRun).findOneOrFail({ where: { flowRunId, organizationId }, select: { flowRunId: true, organizationId: true, status: true, executionTargetAgentId: true, flowSnapshot: true } });
      return waitingForSteps(ds.getRepository(FlowRun), run);
    };

    it('names step and version while no living worker of its tier knows them', async () => {
      const id = await newRun(catalog(OLD), { snapshot: graph(NEW) });
      expect(await reason(id)).toBeUndefined(); // no worker at all is another trouble
      await register('old', [`${HTTP}@${OLD}`]);
      await register('high', [`${HTTP}@${NEW}`], ['HIGH']);
      expect(await reason(id)).toEqual([{ nodeId: 's', componentId: HTTP, version: NEW }]);
      await register('new', [`${HTTP}@${NEW}`]);
      expect(await reason(id)).toBeUndefined();
    });
  });

  describe('for the health page', () => {
    it('counts the runs of each tier', async () => {
      await newRun();
      await newRun(catalog(OLD), { retryIn: 60, attempt: 2 });
      const [failed, done, running] = [await newRun(), await newRun(catalog(OLD), { tier: 'HIGH' }), await newRun(catalog(OLD), { tier: 'LOW' })];
      await ds.query(`UPDATE flow_runs SET status = 'FAILED' WHERE "flowRunId" = $1`, [failed]);
      await ds.query(`UPDATE flow_runs SET status = 'SUCCEEDED' WHERE "flowRunId" = $1`, [done]);
      await ds.query(`UPDATE flow_runs SET status = 'RUNNING' WHERE "flowRunId" = $1`, [running]);
      const none = { wait: 0, active: 0, delayed: 0, failed: 0, completedLastHour: 0, completedLastHourCappedAt500: false };
      expect((await new QueueDepthProbe(ds.getRepository(FlowRun), 500).probe()).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { ...none, name: 'runs-default', wait: 1, delayed: 1, failed: 1 },
        { ...none, name: 'runs-high', completedLastHour: 1 },
        { ...none, name: 'runs-low', active: 1 },
      ]);
    });

    it('sees the workers that gave a sign of life', async () => {
      await register('w1', ['a@1'], ['HIGH', 'LOW']);
      await register('gone', ['a@1']);
      await ds.query(`UPDATE runner_v1.workers SET "heartbeatAt" = now() - interval '31 s' WHERE "workerId" = 'gone'`);
      expect(await liveWorkers(ds.manager)).toEqual([{ workerId: 'w1', tiers: [RunPriorityTierENUM.HIGH, RunPriorityTierENUM.LOW], version: '1.2.3', startedAt: expect.any(Date) as unknown }]);
    });
  });
});
