import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, TimeRangeENUM, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { DashboardConnectorHealthService } from './dashboardConnectorHealth.service.js';
import { DashboardConnectorStatusService } from './dashboardConnectorStatus.service.js';
import { DashboardHeatmapService } from './dashboardHeatmap.service.js';
import { DashboardKpisService } from './dashboardKpis.service.js';
import { DashboardTopFlowsService } from './dashboardTopFlows.service.js';

/** What the widgets count, on the migrated test database. */
describe('dashboard', () => {
  let ds: DataSource;
  let organizationId: string;
  let userId: string;
  const { SUCCEEDED, FAILED, TIMED_OUT, QUEUED, RUNNING, CANCELLED } = RunStatusENUM;

  const flowWith = async (name: string, componentIds: string[], statuses: RunStatusENUM[]): Promise<string> => {
    const { flowId } = await ds.getRepository(Flow).save({ organizationId, name, isActive: true });
    const nodes = componentIds.map((componentId, i) => ({ id: `${i}`, type: 'component', position: { x: 0, y: 0 }, data: { componentId } }));
    const [{ flowVersionId }]: Array<{ flowVersionId: string }> = await ds.query(`INSERT INTO "flow_versions" ("flowId", "organizationId", "versionNumber", "data", "createdByUserId") VALUES ($1, $2, 1, $3, $4) RETURNING "flowVersionId"`, [
      flowId,
      organizationId,
      JSON.stringify({ nodes, edges: [] }),
      userId,
    ]);
    await ds.query(`UPDATE "flows" SET "publishedVersionId" = $1 WHERE "flowId" = $2`, [flowVersionId, flowId]);
    for (const status of statuses) {
      const { flowRunId } = await ds.getRepository(FlowRun).save({ organizationId, flowId, status, triggeredBy: RunTriggerENUM.API, priorityTier: RunPriorityTierENUM.DEFAULT, inputs: {}, flowSnapshot: { nodes: [], edges: [] } });
      for (const id of componentIds) {
        await ds.query(`INSERT INTO "flow_run_vertex_results" ("organizationId", "flowRunId", "vertexId", "componentId", "vendor", "status", "eventSeq") VALUES ($1, $2, $3, $3, $4, 'BUILT', 1)`, [organizationId, flowRunId, id, id.split('.')[0]]);
      }
    }
    return flowId;
  };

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
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'dashboard', slug: `dashboard-${randomUUID()}` }));
    ({ userId } = await ds.getRepository(User).save({ emailOrUserName: `${randomUUID()}@example.test`, name: 'Dashboard', userVerified: true }));
  });
  afterAll(() => ds.destroy());
  afterEach(async () => {
    await ds.query(`UPDATE "flows" SET "publishedVersionId" = NULL WHERE "organizationId" = $1`, [organizationId]);
    for (const table of ['flow_run_vertex_results', 'flow_runs', 'flow_versions', 'flows']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
  });

  const soon = (): Date => new Date(Date.now() + 60_000);

  it('takes the rates of the runs that ended (svc-048-01, svc-048-02)', async () => {
    const busy = await flowWith('busy', [], [SUCCEEDED, SUCCEEDED, SUCCEEDED, FAILED, QUEUED, RUNNING, RUNNING, CANCELLED]);
    await flowWith('has just begun', [], [QUEUED, RUNNING, CANCELLED]);

    const { cells, flowIds } = await new DashboardHeatmapService(ds.getRepository(FlowRun)).get(organizationId, soon());
    expect(cells).toEqual([expect.objectContaining({ flowId: busy, successPct: 75, totalRuns: 4 })]);
    expect(flowIds).toEqual([busy]);
    const kpis = await new DashboardKpisService(ds.getRepository(FlowRun), ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
    expect([kpis.errorRatePct.current, kpis.slaCompliancePct.current]).toEqual([25, 75]);
    const [top] = await new DashboardTopFlowsService(ds.getRepository(FlowRun)).get(organizationId, TimeRangeENUM.LAST_24H, 10, soon());
    expect(top).toMatchObject({ flowId: busy, successPct: 75, totalRuns: 8 });

    await ds.query(`UPDATE "flow_runs" SET "status" = $2 WHERE "flowId" = $1 AND "status" = 'SUCCEEDED'`, [busy, TIMED_OUT]);
    expect((await new DashboardHeatmapService(ds.getRepository(FlowRun)).get(organizationId, soon())).cells[0].successPct).toBe(0);
  });

  it('counts no component of ours as a connector (svc-048-03)', async () => {
    await flowWith('ran', ['core.loop', 'kineticflux.http_request', 'slack.postMessage'], [SUCCEEDED]);
    await flowWith('never ran', ['core.if', 'kineticflux.llm', 'github.createIssue'], []);

    const health = await new DashboardConnectorHealthService(ds.getRepository(FlowRunVertexResult), ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
    expect(health).toEqual({ healthy: 1, degraded: 0, error: 0, paused: 1, total: 2 });
    const status = await new DashboardConnectorStatusService(ds.getRepository(FlowRunVertexResult)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
    expect(status.map((row) => row.vendor)).toEqual(['slack']);
    const kpis = await new DashboardKpisService(ds.getRepository(FlowRun), ds.getRepository(Flow)).get(organizationId, TimeRangeENUM.LAST_24H, soon());
    expect(kpis.activeConnectors.current).toBe(1);
  });
});
