import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource } from 'typeorm';
import { cancelWaitingRunsOfDeletedFlows, FLOW_NOT_DELETED } from './runsOfDeletedFlows.js';

/** svc-924-01: a run of a deleted flow is cancelled or cannot be claimed. The real statements on a scratch Postgres. */
describe('runs of a deleted flow', () => {
  const [ORG, OTHER_ORG] = [randomUUID(), randomUUID()];
  let container: StartedTestContainer;
  let ds: DataSource;

  beforeAll(async () => {
    container = await new GenericContainer('postgres:18-alpine')
      .withExposedPorts(5432)
      .withEnvironment({ POSTGRES_PASSWORD: 'password' })
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
      .start();
    ds = await new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'postgres', password: 'password', database: 'postgres' }).initialize();
    await ds.query(`
      CREATE TABLE flows ("flowId" uuid PRIMARY KEY, "organizationId" uuid NOT NULL, name text NOT NULL, "deletedDate" timestamptz);
      CREATE TABLE flow_runs ("flowRunId" uuid NOT NULL, "organizationId" uuid NOT NULL, "flowId" uuid NOT NULL, status text NOT NULL,
        "enqueuedAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz, "updatedDate" timestamptz) PARTITION BY RANGE ("enqueuedAt");
      CREATE TABLE flow_runs_now PARTITION OF flow_runs FOR VALUES FROM ('2000-01-01') TO ('2100-01-01');
    `);
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await container?.stop();
  });

  const flow = async (organizationId = ORG): Promise<string> => {
    const flowId = randomUUID();
    await ds.query(`INSERT INTO flows VALUES ($1, $2, 'Nightly', NULL)`, [flowId, organizationId]);
    return flowId;
  };
  const run = async (flowId: string, status = 'QUEUED', organizationId = ORG): Promise<string> => {
    const flowRunId = randomUUID();
    await ds.query(`INSERT INTO flow_runs ("flowRunId", "organizationId", "flowId", status) VALUES ($1, $2, $3, $4)`, [flowRunId, organizationId, flowId, status]);
    return flowRunId;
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
