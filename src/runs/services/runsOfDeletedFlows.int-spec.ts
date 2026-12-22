import { DataSource } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { cancelWaitingRunsOfDeletedFlows, FLOW_NOT_DELETED } from './runsOfDeletedFlows.js';

/** svc-924-01: a run of a deleted flow is cancelled or cannot be claimed. Needs the migrated test database, as `npm run test:int` has it. */
describe('runs of a deleted flow (real Postgres)', () => {
  let ds: DataSource;
  let ORG: string;
  let OTHER_ORG: string;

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
    [ORG, OTHER_ORG] = (await orgs.save([1, 2].map((n) => orgs.create({ name: 'deleted-flows', slug: `deleted-flows-${n}-${Date.now()}` })))).map((o) => o.organizationId);
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    for (const organizationId of [ORG, OTHER_ORG]) {
      await ds.getRepository(FlowRun).delete({ organizationId });
      await ds.getRepository(Flow).delete({ organizationId });
      await ds.getRepository(Organization).delete({ organizationId });
    }
    await ds.destroy();
  });

  const flow = async (organizationId = ORG): Promise<string> => (await ds.getRepository(Flow).save(ds.getRepository(Flow).create({ organizationId, name: 'Nightly', isActive: true }))).flowId;
  const run = async (flowId: string, status = 'QUEUED', organizationId = ORG): Promise<string> => {
    const runs = ds.getRepository(FlowRun);
    const row = runs.create({
      organizationId,
      flowId,
      status: status as RunStatusENUM,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 3,
      autoRetry: true,
      inputs: {},
      flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    return (await runs.save(row)).flowRunId;
  };
  const remove = (flowId: string) => ds.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [flowId]);
  const statusOf = async (flowRunId: string) => (await ds.query<Array<{ status: string }>>(`SELECT status FROM flow_runs WHERE "flowRunId" = $1`, [flowRunId]))[0].status;
  /** As AgentRuntimeService.claimStart, and markRunning of the runner. */
  const claim = async (flowRunId: string): Promise<number> => (await ds.query<[unknown, number]>(`UPDATE flow_runs SET status = 'RUNNING' WHERE "flowRunId" = $1 AND status = 'QUEUED' AND ${FLOW_NOT_DELETED}`, [flowRunId]))[1];

  it('can be claimed until the flow is deleted, and again when it is restored', async () => {
    const flowId = await flow();
    expect(await claim(await run(flowId))).toBe(1);
    const waiting = await run(flowId);
    await remove(flowId);
    expect(await claim(waiting)).toBe(0);
    expect(await statusOf(waiting)).toBe('QUEUED');
    await ds.query(`UPDATE flows SET "deletedDate" = NULL WHERE "flowId" = $1`, [flowId]);
    expect(await claim(waiting)).toBe(1);
  });

  it('a started run of a deleted flow is not started once more', async () => {
    const flowId = await flow();
    const started = await run(flowId, 'RUNNING');
    await remove(flowId);
    await ds.query(`UPDATE flow_runs SET status = 'QUEUED' WHERE "flowRunId" = $1`, [started]);
    expect(await claim(started)).toBe(0);
  });

  it('cancels only waiting runs, only of deleted flows, and only of the one asked for', async () => {
    const [kept, gone, foreign] = [await flow(), await flow(), await flow(OTHER_ORG)];
    const [keptRun, waiting, running, foreignRun] = [await run(kept), await run(gone), await run(gone, 'RUNNING'), await run(foreign, 'QUEUED', OTHER_ORG)];
    expect(await cancelWaitingRunsOfDeletedFlows(ds.manager, { organizationId: ORG, flowId: gone })).toEqual([]);
    await remove(gone);
    await remove(foreign);
    expect(await cancelWaitingRunsOfDeletedFlows(ds.manager, { organizationId: OTHER_ORG, flowId: gone })).toEqual([]);
    expect(await cancelWaitingRunsOfDeletedFlows(ds.manager, { organizationId: ORG, flowId: gone })).toEqual([{ flowRunId: waiting, organizationId: ORG, flowId: gone, flowName: 'Nightly' }]);
    expect(await Promise.all([keptRun, waiting, running, foreignRun].map(statusOf))).toEqual(['QUEUED', 'CANCELLED', 'RUNNING', 'QUEUED']);
    expect((await cancelWaitingRunsOfDeletedFlows(ds.manager)).map((r) => r.flowRunId)).toContain(foreignRun);
    expect(await statusOf(keptRun)).toBe('QUEUED');
  });

  it('a claim that waits for the deletion to commit gets nothing', async () => {
    const flowId = await flow();
    const waiting = await run(flowId);
    let claiming!: Promise<number>;
    await ds.transaction(async (em) => {
      await em.query(`UPDATE flows SET "deletedDate" = now() WHERE "flowId" = $1`, [flowId]);
      await cancelWaitingRunsOfDeletedFlows(em, { organizationId: ORG, flowId });
      claiming = claim(waiting);
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(await claiming).toBe(0);
    expect(await statusOf(waiting)).toBe('CANCELLED');
  });
});
