import { config as loadEnv } from 'dotenv';
loadEnv();

/**
 * svc-047-02: the sample comes from one run, so one run is read. The unit spec stubs
 * `getOne()`, which takes the first of all rows it is given, and cannot see how many.
 */
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../app.module.js';
import { FlowSampleSizesService } from './flow-sample-sizes.service.js';

describe('FlowSampleSizesService on Postgres', () => {
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
      synchronize: false,
    }).initialize();
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'sample sizes', slug: `sample-sizes-${Date.now()}` } as Organization));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'sampled', flowData: { nodes: [], edges: [] } } as unknown as Flow));
  });

  afterAll(async () => {
    if (organizationId) {
      await ds.query('DELETE FROM flow_runs WHERE "organizationId" = $1', [organizationId]);
      await ds.query('DELETE FROM flows WHERE "organizationId" = $1', [organizationId]);
      await ds.query('DELETE FROM organizations WHERE "organizationId" = $1', [organizationId]);
    }
    await ds?.destroy();
  });

  it('reads the result of the last successful run only', async () => {
    const run = (minutesAgo: number, status: RunStatusENUM, rows: number) =>
      ds.getRepository(FlowRun).save({
        organizationId,
        flowId,
        status,
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        flowSnapshot: {},
        enqueuedAt: new Date(Date.now() - minutesAgo * 60_000),
        result: { outputs: { up: { rows: Array.from({ length: rows }, (_, i) => i) } } },
      } as unknown as FlowRun);
    await run(3, RunStatusENUM.SUCCEEDED, 3);
    const last = await run(2, RunStatusENUM.SUCCEEDED, 5);
    await run(4, RunStatusENUM.SUCCEEDED, 4);
    await run(1, RunStatusENUM.FAILED, 1);

    let loaded = 0;
    ds.subscribers.push({ listenTo: () => FlowRun, afterLoad: () => void loaded++ });
    const service = new FlowSampleSizesService(ds.getRepository(FlowRun), ds.getRepository(FlowRunVertexResult));

    await expect(service.compute(organizationId, flowId)).resolves.toMatchObject({ sourcedFromRunId: last.flowRunId });
    expect(loaded).toBe(1);
  });
});
