import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { RunsCancelService } from './runsCancel.service.js';
import { cancelWaitingRunsOfDeletedFlows } from './runsOfDeletedFlows.js';
import { RunsReconcilerService } from './runsReconciler.service.js';

/** The sweep of queued runs against a real Postgres. Needs the migrated test database, as `npm run test:int` has it. */
describe('sweep of queued runs (real Postgres)', () => {
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;
  const add = jest.fn<Promise<void>, [string, { flowRunId: string }]>().mockResolvedValue(undefined);

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
    }).initialize();
    const orgs = ds.getRepository(Organization);
    ({ organizationId } = await orgs.save(orgs.create({ name: 'queued-sweep', slug: `queued-sweep-${Date.now()}` })));
    const flows = ds.getRepository(Flow);
    ({ flowId } = await flows.save(flows.create({ organizationId, name: 'Nightly', isActive: true })));
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds.getRepository(FlowRun).delete({ organizationId });
    await ds.getRepository(Flow).delete({ organizationId });
    await ds.getRepository(Organization).delete({ organizationId });
    await ds.destroy();
  });

  const minutes = (n: number): Date => new Date(Date.now() + n * 60_000);
  const queued = async (retryAvailableAt: Date | null): Promise<string> => {
    const runs = ds.getRepository(FlowRun);
    const { flowRunId } = await runs.save(
      runs.create({
        organizationId,
        flowId,
        status: RunStatusENUM.QUEUED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: retryAvailableAt ? 2 : 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        retryAvailableAt,
      }),
    );
    await ds.query(`UPDATE flow_runs SET "enqueuedAt" = $2 WHERE "flowRunId" = $1`, [flowRunId, minutes(-60)]);
    return flowRunId;
  };

  /** Every `run.cancelled` that a listener got, and how many listeners worked at the same time. */
  let told: Array<{ flowRunId: string }> = [];
  let open = 0;
  let most = 0;
  let onTold: () => void = () => undefined;
  beforeEach(() => {
    told = [];
    open = most = 0;
    onTold = () => undefined;
  });
  const queue = { add, remove: jest.fn().mockResolvedValue(0), name: 'q' } as never;
  /** One svc pod, with a listener that writes to Postgres as the audit does. */
  const pod = () => {
    const emitter = new EventEmitter2({ wildcard: true });
    const listener = async (event: { flowRunId: string }): Promise<void> => {
      most = Math.max(most, ++open);
      await ds.query('SELECT pg_sleep(0.005)');
      open--;
      told.push(event);
      onTold();
    };
    emitter.on('run.cancelled', listener as (event: { flowRunId: string }) => void);
    const shutdown = new ShutdownCoordinator();
    const runs = ds.getRepository(FlowRun);
    const canceller = new RunsCancelService(runs, runs, queue, queue, queue, new KFEventEmitterV2(emitter), {} as never, shutdown);
    const lock = { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } as never;
    const sweeper = new RunsReconcilerService(runs, runs, ds.getRepository(FlowRunVertexResult), queue, queue, queue, lock, canceller);
    return { canceller, sweeper, shutdown };
  };
  const ids = (): string[] => told.map((event) => event.flowRunId).sort();
  const pending = async (): Promise<number> => (await ds.query<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM pending_run_cancel_events WHERE "organizationId" = $1`, [organizationId]))[0].n;

  /** The deletion of a flow commits with `count` waiting runs. Nothing has been told yet. */
  const deletedWith = async (count: number, work: (runs: string[]) => Promise<void>): Promise<void> => {
    const runs = await Promise.all(Array.from({ length: count }, () => queued(null)));
    await ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [flowId]);
    try {
      expect(await ds.transaction((em) => cancelWaitingRunsOfDeletedFlows(em, { organizationId, flowId }))).toHaveLength(count);
      await work(runs.sort());
      expect(await pending()).toBe(0);
    } finally {
      await ds.query(`UPDATE flows SET "deletedDate" = NULL WHERE "flowId" = $1`, [flowId]);
    }
  };

  it('tells of each cancelled run once, although the server that deleted the flow has died (svc-927-02)', () =>
    deletedWith(30, async (runs) => {
      await Promise.all([pod().sweeper.sweepStaleQueuedRuns(), pod().sweeper.sweepStaleQueuedRuns(), pod().canceller.announceCancelled()]);
      expect(ids()).toEqual(runs);
      expect(told).toContainEqual({ organizationId, flowId, flowName: 'Nightly', flowRunId: runs[0], errorType: null, errorMessage: null, actorUserId: null });
      await pod().sweeper.sweepStaleQueuedRuns();
      expect(told).toHaveLength(30);
    }));

  it('tells the servers that a run which was sent to an agent holds its slot no more (svc-002-05)', () =>
    deletedWith(2, async ([onAgent]) => {
      const agentId = '11111111-1111-4111-8111-111111111111';
      await ds.getRepository(FlowRun).update({ flowRunId: onAgent, organizationId }, { executionTargetAgentId: agentId });
      const query = jest.spyOn(ds, 'query');
      try {
        await pod().canceller.announceCancelled();
        expect(query.mock.calls.filter(([sql]) => sql.includes('pg_notify')).map(([, params]) => params as unknown)).toEqual([['agent_changes', JSON.stringify({ kind: 'run_ended', agentId, flowRunId: onAgent })]]);
      } finally {
        query.mockRestore();
      }
    }));

  it('waits for the listeners, so that a large backlog leaves the database to others (svc-929-02)', () =>
    deletedWith(300, async (runs) => {
      const { canceller } = pod();
      // Two flows deleted at once are told one after the other.
      await Promise.all([canceller.announceCancelled(), canceller.announceCancelled()]);
      expect(ids()).toEqual(runs);
      expect(most).toBeLessThanOrEqual(5);
    }));

  it('stops at a TERM after the events that are under way, and the next server goes on at once (svc-929-02)', () =>
    deletedWith(100, async (runs) => {
      const first = pod();
      const half = new Promise<void>((resolve) => (onTold = () => told.length >= 30 && resolve()));
      const announcing = first.canceller.announceCancelled();
      await half;
      await first.shutdown.beforeApplicationShutdown();
      expect(open).toBe(0);
      const before = told.length;
      await announcing;
      expect(before).toBeLessThan(100);
      expect(told).toHaveLength(before);
      await pod().sweeper.sweepStaleQueuedRuns();
      expect(ids()).toEqual(runs);
    }));

  it('tells again what a killed server had begun, once its claim is old', () =>
    deletedWith(1, async (runs) => {
      await ds.query(`UPDATE pending_run_cancel_events SET "claimedAt" = now() - interval '1 minute'`);
      await pod().sweeper.sweepStaleQueuedRuns();
      expect(told).toEqual([]);
      await ds.query(`UPDATE pending_run_cancel_events SET "claimedAt" = now() - interval '6 minutes'`);
      await pod().sweeper.sweepStaleQueuedRuns();
      expect(ids()).toEqual(runs);
    }));

  it('puts a retry back when it is due, not before (svc-923-01)', async () => {
    const first = await queued(null);
    const waiting = await queued(minutes(60));
    const due = await queued(minutes(-30));
    await pod().sweeper.reconcileStaleQueuedRuns();

    const offered = add.mock.calls.map(([, job]) => job.flowRunId);
    expect(offered).toEqual(expect.arrayContaining([first, due]));
    expect(offered).not.toContain(waiting);
  });
});
