import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, TimeRangeENUM } from '@kineticflux/shared-dto';
import { DashboardKpisService } from '../../dashboard/services/dashboardKpis.service.js';
import { DashboardThroughputService } from '../../dashboard/services/dashboardThroughput.service.js';
import { ENTITIES } from '../../entities.js';
import { PlatformDashboardService } from '../../platform/services/platformDashboard.service.js';
import { RunsQueryService } from './runsQuery.service.js';

/** The run of a template test stays for a day, for its logs. It is no run of the organization's work. */
describe('the run of a template test (svc-1021-05), on the migrated test database', () => {
  let ds: DataSource;
  let organizationId: string;
  let runs: Repository<FlowRun>;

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
    runs = ds.getRepository(FlowRun);
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'template tests', slug: `template-tests-${randomUUID()}` }));
  });
  afterAll(async () => {
    for (const table of ['flow_runs', 'flows', 'organizations']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  const ran = async (name: string, triggeredBy: RunTriggerENUM, status = RunStatusENUM.FAILED): Promise<string> => {
    const { flowId } = await ds.getRepository(Flow).save({ organizationId, name, isActive: true });
    await runs.save({ organizationId, flowId, status, triggeredBy, priorityTier: RunPriorityTierENUM.DEFAULT, inputs: {}, flowSnapshot: { nodes: [], edges: [] } });
    return flowId;
  };

  it('is not in the flow filter of the run list, the KPIs, the throughput or the numbers of the platform', async () => {
    const platform = new PlatformDashboardService(runs, ds.getRepository(Organization));
    const before = await platform.getDashboard({ window: '24h' });
    const flowId = await ran('work', RunTriggerENUM.API);
    await ran('__test_run_1', RunTriggerENUM.TEMPLATE_TEST, RunStatusENUM.SUCCEEDED);
    const soon = new Date(Date.now() + 60_000);

    const query = new RunsQueryService(runs, ds.getRepository(Flow), undefined as never, undefined as never);
    expect((await query.listFlowFilterOptions(organizationId)).map((flow) => flow.flowId)).toEqual([flowId]);

    const kpis = await new DashboardKpisService(runs, ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon);
    expect(kpis.errorRatePct.current).toBe(100);

    const { buckets } = await new DashboardThroughputService(runs).get(organizationId, TimeRangeENUM.LAST_24H, soon);
    expect(buckets.reduce((sum, bucket) => sum + bucket.successCount + bucket.errorCount, 0)).toBe(1);

    const after = await platform.getDashboard({ window: '24h' });
    expect([after.kpis.runsTotal - before.kpis.runsTotal, after.kpis.runsFailed - before.kpis.runsFailed]).toEqual([1, 1]);
  });
});
