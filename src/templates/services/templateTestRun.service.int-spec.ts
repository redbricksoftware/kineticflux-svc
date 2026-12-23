import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowVersion, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { TEST_RUN_KEPT_MS, TemplateTestRunService } from './templateTestRun.service.js';

/** What is left of a test run after its end, on Postgres. (svc-109-01) */
describe('TemplateTestRunService after the end of a run (real DB)', () => {
  let dataSource: DataSource;
  let service: TemplateTestRunService;
  let organizationId: string;
  let userId: string;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: [...ENTITIES],
      synchronize: false,
    });
    await dataSource.initialize();
    installMissingOrgFilterGuard(dataSource);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  beforeEach(async () => {
    const flows = dataSource.getRepository(Flow);
    service = new TemplateTestRunService(dataSource, flows, {} as never, {} as never, {} as never, {} as never);
    const em = dataSource.manager;
    ({ organizationId } = await em.save(Organization, em.create(Organization, { name: 'test runs', slug: `test-runs-${randomUUID()}` })));
    ({ userId } = await em.save(User, em.create(User, { emailOrUserName: `${randomUUID()}@example.invalid`, name: 'A B', password: 'x' })));
  });

  afterEach(async () => {
    await dataSource.getRepository(FlowRun).delete({ organizationId });
    await dataSource.getRepository(FlowVersion).delete({ organizationId });
    await dataSource.getRepository(Flow).delete({ organizationId });
    await dataSource.getRepository(Organization).delete({ organizationId });
    await dataSource.getRepository(User).delete({ userId });
  });

  const MINUTE = 60_000;
  /** A flow that began two days ago, with a run that ended so long ago, or not yet. */
  async function flow(name: string, endedMsAgo: number | null, isEphemeralTestRun = true, status = RunStatusENUM.RUNNING): Promise<string> {
    const em = dataSource.manager;
    const { flowId } = await em.save(Flow, em.create(Flow, { organizationId, name, isActive: true, isEphemeralTestRun }));
    const { flowVersionId } = await em.save(FlowVersion, em.create(FlowVersion, { organizationId, flowId, versionNumber: 1, createdByUserId: userId, data: { nodes: [], edges: [] } as never }));
    await em.save(
      FlowRun,
      em.create(FlowRun, {
        organizationId,
        flowId,
        flowVersionId,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
        status: endedMsAgo === null ? status : RunStatusENUM.FAILED,
        finishedAt: endedMsAgo === null ? null : new Date(Date.now() - endedMsAgo),
        flowSnapshot: { nodes: [], edges: [] } as never,
      }),
    );
    await em.query(`UPDATE "flows" SET "createdDate" = now() - interval '2 days' WHERE "flowId" = $1 AND "organizationId" = $2`, [flowId, organizationId]);
    return flowId;
  }

  /** Which flows the lists show, and which have a run to look at. */
  const left = async () => {
    const names = (rows: Flow[]) => rows.map(({ name }) => name).sort();
    const all = await dataSource.getRepository(Flow).find({ where: { organizationId }, withDeleted: true });
    const runs = new Set((await dataSource.getRepository(FlowRun).find({ where: { organizationId } })).map(({ flowId }) => flowId));
    return { listed: names(await dataSource.getRepository(Flow).find({ where: { organizationId } })), withRun: names(all.filter(({ flowId }) => runs.has(flowId))) };
  };

  it('the flow leaves the lists when its run has ended, and the run can still be looked at', async () => {
    const started = (service as unknown as { ephemeralFlowIds: Set<string> }).ephemeralFlowIds;
    for (const flowId of [await flow('ended', 0), await flow('ended, not yet in the row', null), await flow('waits in the row', null, true, RunStatusENUM.QUEUED), await flow('of a user', 0, false)]) {
      started.add(flowId);
      await service.onRunTerminal({ flowId });
    }
    await flow('another', 0);
    expect(await left()).toEqual({ listed: ['another', 'of a user', 'waits in the row'], withRun: ['another', 'ended', 'ended, not yet in the row', 'of a user', 'waits in the row'] });
    expect(started.size).toBe(0);
  });

  it('the sweep deletes a test run a day after its end, hides what ended elsewhere, and leaves what still runs', async () => {
    await flow('long ago', TEST_RUN_KEPT_MS + MINUTE);
    await flow('today', TEST_RUN_KEPT_MS - MINUTE);
    await flow('still running', null);
    await flow('of a user', 2 * TEST_RUN_KEPT_MS, false);
    await service.sweepOrphans();
    expect(await left()).toEqual({ listed: ['of a user', 'still running'], withRun: ['of a user', 'still running', 'today'] });
  });

  it('a hidden one is deleted by its route', async () => {
    const flowId = await flow('ended', 0);
    await service.sweepOrphans();
    expect(await service.findFlowOrThrow(flowId)).toMatchObject({ flowId, organizationId, isEphemeralTestRun: true });
    await service.deleteEphemeralFlow(flowId);
    expect(await left()).toEqual({ listed: [], withRun: [] });
  });
});
