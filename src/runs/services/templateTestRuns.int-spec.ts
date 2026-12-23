import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, TimeRangeENUM } from '@kineticflux/shared-dto';
import { RunStatusAlertConsumer } from '../../alerts/eventControllers/runStatus.consumer.js';
import type { AlertService } from '../../alerts/services/alerts.service.js';
import { DashboardConnectorHealthService } from '../../dashboard/services/dashboardConnectorHealth.service.js';
import { DashboardConnectorStatusService } from '../../dashboard/services/dashboardConnectorStatus.service.js';
import { DashboardKpisService } from '../../dashboard/services/dashboardKpis.service.js';
import { DashboardThroughputService } from '../../dashboard/services/dashboardThroughput.service.js';
import { ENTITIES } from '../../entities.js';
import { RecentVendorFailuresProbe } from '../../platform/connector-vendor-health/probes/recentVendorFailures.probe.js';
import { VendorBreakdownProbe } from '../../platform/connector-vendor-health/probes/vendorBreakdown.probe.js';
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
    await ds.query(`UPDATE "flows" SET "publishedVersionId" = NULL WHERE "organizationId" = $1`, [organizationId]);
    for (const table of ['flow_run_vertex_results', 'flow_runs', 'flow_versions', 'flows', 'organizations']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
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

  describe('the steps of template tests (svc-1024-03)', () => {
    const soon = () => new Date(Date.now() + 60_000);
    /** A run with one failed step of `vendor`, in a published flow with that step. */
    const failedStep = async (vendor: string, triggeredBy: RunTriggerENUM): Promise<{ flowId: string; flowRunId: string }> => {
      const isTest = triggeredBy === RunTriggerENUM.TEMPLATE_TEST;
      const { flowId } = await ds.getRepository(Flow).save({ organizationId, name: vendor, isActive: true, isEphemeralTestRun: isTest });
      const [{ userId }] = await ds.query<Array<{ userId: string }>>(`INSERT INTO "users" ("emailOrUserName", "name") VALUES ($1, 'x') RETURNING "userId"`, [`${randomUUID()}@example.invalid`]);
      const nodes = [{ id: 'a', data: { componentId: `${vendor}.send` } }];
      await ds.query(
        `WITH v AS (INSERT INTO "flow_versions" ("flowId", "organizationId", "versionNumber", "data", "createdByUserId") VALUES ($1, $2, 1, $3, $4) RETURNING "flowVersionId")
         SELECT "flowVersionId" FROM v`,
        [flowId, organizationId, JSON.stringify({ nodes, edges: [] }), userId],
      );
      await ds.query(`UPDATE "flows" f SET "publishedVersionId" = v."flowVersionId" FROM "flow_versions" v WHERE v."flowId" = f."flowId" AND f."flowId" = $1 AND f."organizationId" = $2`, [flowId, organizationId]);
      const { flowRunId } = await runs.save({ organizationId, flowId, status: RunStatusENUM.FAILED, triggeredBy, priorityTier: RunPriorityTierENUM.DEFAULT, inputs: {}, flowSnapshot: { nodes: [], edges: [] } });
      await ds.query(`INSERT INTO "flow_run_vertex_results" ("organizationId", "flowRunId", "vertexId", "componentId", "vendor", "status", "eventSeq") VALUES ($1, $2, 'a', $3, $4, 'FAILED', 1)`, [organizationId, flowRunId, `${vendor}.send`, vendor]);
      return { flowId, flowRunId };
    };
    const results = () => ds.getRepository(FlowRunVertexResult);
    /** The vendors that each page names, of `work` and `test`. */
    const named = async (work: string, test: string) => {
      const only = (rows: Array<{ vendor: string }>) => rows.map((row) => row.vendor).filter((vendor) => [work, test].includes(vendor));
      return {
        status: only(await new DashboardConnectorStatusService(results()).get(organizationId, TimeRangeENUM.LAST_7D, soon())),
        health: only(await new DashboardConnectorHealthService(results(), ds.getRepository(Flow)).aggregateByVendor(organizationId, new Date(Date.now() - 7 * 86_400_000), soon())),
        failures: only(await new RecentVendorFailuresProbe(results()).probe()),
      };
    };

    it('count for no connector, also after the run of the test was deleted, and raise no alert', async () => {
      const [work, test] = [`work${randomUUID().slice(0, 8)}`, `test${randomUUID().slice(0, 8)}`];
      const kpis = () => new DashboardKpisService(runs, ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
      const before = (await kpis()).activeConnectors.current;
      const real = await failedStep(work, RunTriggerENUM.API);
      const tested = await failedStep(test, RunTriggerENUM.TEMPLATE_TEST);

      expect((await kpis()).activeConnectors.current - before).toBe(1);
      expect(await named(work, test)).toEqual({ status: [work], health: [work], failures: [work] });
      const breakdown = await new VendorBreakdownProbe(results()).probe();
      expect(breakdown.map((row) => row.vendor).filter((vendor) => [work, test].includes(vendor))).toEqual([work]);
      const health = await new DashboardConnectorHealthService(results(), ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
      expect(health).toMatchObject({ error: 1, paused: 0 });

      const create = jest.fn();
      const consumer = new RunStatusAlertConsumer({ create } as unknown as AlertService, runs);
      for (const run of [real, tested]) await consumer.onRunFailed({ organizationId, ...run });
      expect(create.mock.calls.map(([alert]: [{ sourceId: string }]) => alert.sourceId)).toEqual([real.flowId]);

      await ds.query(`DELETE FROM "flow_runs" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [tested.flowRunId, organizationId]);
      expect(await named(work, test)).toEqual({ status: [work], health: [work], failures: [work] });
    });
  });
});
