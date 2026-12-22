import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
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

  const sendMessage = jest.fn<Promise<void>, [string, { flowRunId: string }]>().mockResolvedValue(undefined);
  const announced = (): string[] => sendMessage.mock.calls.filter(([name]) => name === 'run.cancelled').map(([, { flowRunId }]) => flowRunId);
  const queue = { add, remove: jest.fn().mockResolvedValue(0), name: 'q' } as never;
  const canceller = () => new RunsCancelService(ds.getRepository(FlowRun), ds.getRepository(FlowRun), queue, queue, queue, { sendMessage } as never, {} as never);
  const sweeper = () => new RunsReconcilerService(ds.getRepository(FlowRun), ds.getRepository(FlowRun), ds.getRepository(FlowRunVertexResult), queue, queue, queue, {} as never, canceller());

  it('sends run.cancelled of a deleted flow, once, although the server that deleted it has died (svc-927-02)', async () => {
    const runs = [await queued(null), await queued(null)];
    await ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [flowId]);
    try {
      const cancelled = await ds.transaction((em) => cancelWaitingRunsOfDeletedFlows(em, { organizationId, flowId }));
      expect(cancelled.map((r) => r.flowRunId).sort()).toEqual([...runs].sort());
      // Committed, and nobody was there to announce it. Then two servers sweep at the same time.
      await Promise.all([sweeper().reconcileStaleQueuedRuns(), sweeper().reconcileStaleQueuedRuns()]);
      expect(announced().sort()).toEqual([...runs].sort());
      expect(sendMessage).toHaveBeenCalledWith('run.cancelled', { organizationId, flowId, flowName: 'Nightly', flowRunId: runs[0], errorType: null, errorMessage: null });
      // The first server was only slow.
      await canceller().announceCancelled(cancelled);
      await sweeper().reconcileStaleQueuedRuns();
      expect(announced()).toHaveLength(2);
    } finally {
      await ds.query(`UPDATE flows SET "deletedDate" = NULL WHERE "flowId" = $1`, [flowId]);
    }
  });

  it('puts a retry back when it is due, not before (svc-923-01)', async () => {
    const first = await queued(null);
    const waiting = await queued(minutes(60));
    const due = await queued(minutes(-30));
    await sweeper().reconcileStaleQueuedRuns();

    const offered = add.mock.calls.map(([, job]) => job.flowRunId);
    expect(offered).toEqual(expect.arrayContaining([first, due]));
    expect(offered).not.toContain(waiting);
  });
});
