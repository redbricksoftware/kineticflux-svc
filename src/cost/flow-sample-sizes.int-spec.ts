import { config as loadEnv } from 'dotenv';
loadEnv();

/**
 * svc-047-02: the sample comes from one run, so one run is read. The unit spec stubs
 * `getOne()`, which takes the first of all rows it is given, and cannot see how many.
 */
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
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

  it('has one size for each step, the average of its iterations, and reads no vertex result as an entity (svc-047-09)', async () => {
    const run = await ds.getRepository(FlowRun).save({
      organizationId,
      flowId,
      status: RunStatusENUM.SUCCEEDED,
      triggeredBy: RunTriggerENUM.MANUAL_UI,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      flowSnapshot: {},
      enqueuedAt: new Date(),
      result: { outputs: {} },
    } as unknown as FlowRun);
    const row = (vertexId: string, outputSummary: unknown, iterationIndex: number | null = null) =>
      ds.getRepository(FlowRunVertexResult).save({ organizationId, flowRunId: run.flowRunId, vertexId, componentId: 'x', status: VertexResultStatusENUM.BUILT, eventSeq: '1', iterationIndex, outputSummary } as unknown as FlowRunVertexResult);
    await row('body', { keys: [], size: 100 }, 0);
    await row('body', { keys: [], size: 9_000 }, 1);
    await row('body', null, 2);
    await row('large', { keys: [], size: 10_000 });
    await row('none', null);

    let loaded = 0;
    ds.subscribers.push({ listenTo: () => FlowRunVertexResult, afterLoad: () => void loaded++ });
    const service = new FlowSampleSizesService(ds.getRepository(FlowRun), ds.getRepository(FlowRunVertexResult));

    await expect(service.compute(organizationId, flowId)).resolves.toMatchObject({ sourcedFromRunId: run.flowRunId, sampleSizesByVertexId: { body: 4_550, large: 10_000 }, atLimitVertexIds: ['large'] });
    expect(loaded).toBe(0);
  });
});
