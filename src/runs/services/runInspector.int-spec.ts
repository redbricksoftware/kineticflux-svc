import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { FLOW_OUTPUTS_KIND, Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { RunInspectorService } from './runInspector.service.js';

describe('what the vertices gave in a run that a FlowReturn ended (svc-094-04), on the migrated test database', () => {
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;
  let service: RunInspectorService;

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
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'inspector', slug: `inspector-${randomUUID()}` }));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'callable', isActive: true }));
    service = new RunInspectorService(ds.getRepository(FlowRun), ds.getRepository(FlowRunVertexResult));
  });
  afterAll(async () => {
    for (const table of ['flow_run_vertex_results', 'flow_runs', 'flows', 'organizations']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  const flowSnapshot = {
    nodes: [
      { id: 'http', position: { x: 0, y: 0 }, data: { componentId: 'core.http' } },
      { id: 'back', position: { x: 0, y: 0 }, data: { componentId: 'core.flow_return', note: 'n' } },
    ],
    edges: [{ id: 'e', source: 'http', sourceHandle: 'body', target: 'back', targetHandle: 'answer' }],
  };
  const ran = async (result: object, minutesAgo: number): Promise<string> => {
    const { flowRunId } = await ds.getRepository(FlowRun).save({
      organizationId,
      flowId,
      status: RunStatusENUM.SUCCEEDED,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      inputs: {},
      flowSnapshot,
      result,
      enqueuedAt: new Date(Date.now() - minutesAgo * 60_000),
    } as unknown as FlowRun);
    return flowRunId;
  };
  const gave = (flowRunId: string, vertexId: string, outputPayload: object | null, eventSeq: string, iterationIndex: number | null = null) =>
    ds.getRepository(FlowRunVertexResult).save({
      organizationId,
      flowRunId,
      vertexId,
      componentId: 'core.http',
      status: VertexResultStatusENUM.BUILT,
      outputPayload,
      eventSeq,
      iterationIndex,
      loopIterationPath: iterationIndex === null ? null : String(iterationIndex),
    } as unknown as FlowRunVertexResult);

  it('is in their rows, not under a name of the flow that is the same', async () => {
    const older = await ran({ outputs: { http: { body: 'older' }, only: { v: 1 } } }, 10);
    // An output of the flow has the name of a vertex.
    const flowRunId = await ran({ kind: FLOW_OUTPUTS_KIND, outputs: { http: 'an output of the flow', only: 'also' } }, 5);
    await gave(flowRunId, 'http', { body: 'newer' }, '5');
    await gave(flowRunId, 'http', null, '9');
    await gave(flowRunId, 'looped', { v: 'first' }, '6', 0);
    await gave(flowRunId, 'looped', { v: 'last' }, '7', 1);

    expect(await service.getVertexOutput(organizationId, flowRunId, 'http')).toEqual({ output: { body: 'newer' } });
    expect(await service.getVertexOutput(organizationId, flowRunId, 'looped')).toEqual({ output: { v: 'last' } });
    expect(await service.getVertexOutput(organizationId, flowRunId, 'only')).toEqual({ output: null });
    expect(await service.getVertexInput(organizationId, flowRunId, 'back')).toMatchObject({ input: { note: 'n', answer: 'newer' }, wiredInputs: ['answer'] });
    expect(await service.getLatestVertexOutput(organizationId, flowId, 'http')).toMatchObject({ flowRunId, output: { body: 'newer' } });
    // The newest run has nothing of this one.
    expect(await service.getLatestVertexOutput(organizationId, flowId, 'only')).toMatchObject({ flowRunId: older, output: { v: 1 } });
  });
});
