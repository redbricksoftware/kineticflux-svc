import { Flow, FlowRun, Organization, RunStatusENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../app.module.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { RunsCancelService } from './runsCancel.service.js';

const { CANCELLED, FAILED, QUEUED, RUNNING } = RunStatusENUM;

/** The one statement that cancels a run, against a real Postgres. Needs the migrated test database, as `npm run test:int` has it. */
describe('cancel of a run (real Postgres)', () => {
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;
  const events = { sendMessage: jest.fn() };

  beforeAll(async () => {
    ds = await new DataSource({ type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entities: ENTITIES }).initialize();
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'cancel', slug: `cancel-${Date.now()}` }));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'Nightly' }));
  });
  beforeEach(() => events.sendMessage.mockReset());
  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds.getRepository(FlowRun).delete({ organizationId });
    await ds.getRepository(Flow).delete({ organizationId });
    await ds.getRepository(Organization).delete({ organizationId });
    await ds.destroy();
  });

  const newRun = async (status: RunStatusENUM, agentId: string | null = null): Promise<string> =>
    (
      await ds.query<Array<{ flowRunId: string }>>(
        `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", "flowSnapshot", "enqueueNonce", "executionTargetAgentId")
         VALUES ($1, $2, $3, 'API', 'DEFAULT', '{}', gen_random_uuid(), $4) RETURNING "flowRunId"`,
        [organizationId, flowId, status, agentId],
      )
    )[0].flowRunId;
  const row = async (flowRunId: string) =>
    (await ds.query<Array<{ status: string; finishedAt: Date | null; cancelRequestedAt: Date | null; enqueueNonce: string }>>(`SELECT status, "finishedAt", "cancelRequestedAt", "enqueueNonce" FROM flow_runs WHERE "flowRunId" = $1`, [flowRunId]))[0];
  /** `meanwhile` happens after the service has read the run and told the worker, before it writes. */
  const cancel = (flowRunId: string, meanwhile: () => Promise<unknown> = () => Promise.resolve()) => {
    const redis = { set: jest.fn().mockResolvedValue('OK'), publish: jest.fn(async () => (await meanwhile(), 1)) } as never;
    const runs = ds.getRepository(FlowRun);
    return new RunsCancelService(runs, runs, events as never, redis, new ShutdownCoordinator()).cancel(organizationId, flowRunId, 'user-1');
  };
  const set = (flowRunId: string, status: RunStatusENUM) => ds.query(`UPDATE flow_runs SET status = $2 WHERE "flowRunId" = $1`, [flowRunId, status]);

  it('ends a waiting run', async () => {
    const id = await newRun(QUEUED);
    await expect(cancel(id)).resolves.toEqual({ flowRunId: id, status: CANCELLED });
    expect(await row(id)).toMatchObject({ status: CANCELLED, finishedAt: expect.any(Date) as unknown, cancelRequestedAt: null });
    expect(events.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('notes the request in a running one, whose attempt can then only end it', async () => {
    const id = await newRun(RUNNING);
    await expect(cancel(id)).resolves.toEqual({ flowRunId: id, status: RUNNING });
    const { enqueueNonce, ...run } = await row(id);
    expect(run).toEqual({ status: RUNNING, finishedAt: null, cancelRequestedAt: expect.any(Date) as unknown });
    const say = async (sql: string) => (await ds.query<Array<{ x: unknown }>>(`SELECT ${sql} AS x`, [id, enqueueNonce]))[0].x;
    expect(await say('runner_v1.reset_for_retry($1, $2, NULL, 0, 0)')).toBeNull();
    expect(await say('runner_v1.give_back_run($1, $2, false)')).toBe(false);
    expect(await say(`runner_v1.finish_run($1, $2, 'CANCELLED', NULL, NULL, 0)`)).toMatchObject({ organizationId, flowId });
    expect(await row(id)).toMatchObject({ status: CANCELLED });
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('goes by the row as it is now, whatever was read before', async () => {
    const [claimed, waitsAgain, over] = [await newRun(QUEUED), await newRun(RUNNING), await newRun(RUNNING)];
    await expect(cancel(claimed, () => set(claimed, RUNNING))).resolves.toMatchObject({ status: RUNNING });
    expect(await row(claimed)).toMatchObject({ status: RUNNING, cancelRequestedAt: expect.any(Date) as unknown });
    await expect(cancel(waitsAgain, () => set(waitsAgain, QUEUED))).resolves.toMatchObject({ status: CANCELLED });
    await cancel(over, () => set(over, FAILED));
    expect(await row(over)).toMatchObject({ status: FAILED, cancelRequestedAt: null });
    expect(events.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('writes nothing to a run that an agent executes', async () => {
    const id = await newRun(RUNNING, '11111111-1111-4111-8111-111111111111');
    const before = await row(id);
    await expect(cancel(id)).resolves.toMatchObject({ status: RUNNING });
    expect(await row(id)).toEqual(before);
  });
});
