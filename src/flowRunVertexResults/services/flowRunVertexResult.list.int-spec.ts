import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { FlowRunVertexResultService } from './flowRunVertexResult.service.js';

/** The order and the limit of the two lists, on the migrated test database. */
describe('FlowRunVertexResultService, the rows of a run', () => {
  let ds: DataSource;
  let service: FlowRunVertexResultService;
  let [organizationId, flowRunId] = ['', ''];
  const saved = process.env.VERTEX_RESULTS_LIST_CAP;

  beforeAll(async () => {
    process.env.VERTEX_RESULTS_LIST_CAP = '6';
    jest.resetModules();
    const { FlowRunVertexResultService: Service } = await import('./flowRunVertexResult.service.js');
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
    }).initialize();
    const rows = ds.getRepository(FlowRunVertexResult);
    const runs = ds.getRepository(FlowRun);
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'list', slug: `list-${randomUUID()}` }));
    const { flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'list', isActive: true });
    ({ flowRunId } = await runs.save({ organizationId, flowId, status: RunStatusENUM.SUCCEEDED, triggeredBy: RunTriggerENUM.API, priorityTier: RunPriorityTierENUM.DEFAULT, inputs: {}, flowSnapshot: { nodes: [], edges: [] } }));
    service = new Service(rows, rows.extend({}), runs, runs, ds, { emit: jest.fn() } as unknown as KFEventEmitterV2);
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.VERTEX_RESULTS_LIST_CAP;
    else process.env.VERTEX_RESULTS_LIST_CAP = saved;
    for (const table of ['flow_runs', 'flows', 'organizations']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });
  afterEach(() => ds.query(`DELETE FROM "flow_run_vertex_results" WHERE "organizationId" = $1`, [organizationId]));

  /** An iteration of a loop has a path; seq 0 and no component: a payload that came before the event. */
  const add = (vertexId: string, eventSeq: number, status = VertexResultStatusENUM.BUILT, loopIterationPath: string | null = null): Promise<unknown> =>
    ds.query(`INSERT INTO "flow_run_vertex_results" ("organizationId", "flowRunId", "vertexId", "componentId", "status", "eventSeq", "loopIterationPath") VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      organizationId,
      flowRunId,
      vertexId,
      eventSeq ? 'c.x' : '',
      status,
      eventSeq,
      loopIterationPath,
    ]);
  const { BUILT, BUILDING, FAILED, TIMED_OUT } = VertexResultStatusENUM;

  it('gives the rows in the order of the events, and those that wait for one last (svc-053-01, svc-054-02)', async () => {
    await add('waits', 0, BUILDING);
    await add('second', 20);
    await add('first', 10);
    const { results, truncated } = await service.listByRunId(organizationId, flowRunId);
    expect(results.map((r) => [r.vertexId, r.pendingEventSync])).toEqual([
      ['first', false],
      ['second', false],
      ['waits', true],
    ]);
    expect(truncated).toBe(false);
  });

  it('leaves out iterations that went well, not the steps after the loop or the failures (svc-054-03)', async () => {
    await add('before', 1);
    for (let i = 0; i < 8; i++) await add('inLoop', 10 + i, i === 6 ? FAILED : i === 7 ? TIMED_OUT : BUILT, `${i}`);
    await add('after', 30, FAILED);
    await add('waits', 0, BUILDING);
    const { results, truncated } = await service.listByRunId(organizationId, flowRunId);
    expect(results.map((r) => `${r.vertexId} ${r.loopIterationPath ?? ''}`.trim())).toEqual(['before', 'inLoop 0', 'inLoop 1', 'inLoop 6', 'inLoop 7', 'after']);
    expect(truncated).toBe(true);
  });

  it('findFailed asks the primary, since the replica may not have a run that has just ended (svc-051-03)', async () => {
    await add('failed', 10, FAILED);
    const replica = jest.spyOn((service as unknown as { readRepo: { createQueryBuilder: () => unknown } }).readRepo, 'createQueryBuilder');
    try {
      expect(await service.findFailed(organizationId, flowRunId)).toHaveLength(1);
      expect(replica).not.toHaveBeenCalled();
    } finally {
      replica.mockRestore();
    }
  });

  it('findFailed gives the failures alone, those outside of a loop first', async () => {
    for (let i = 0; i < 8; i++) await add('inLoop', 10 + i, FAILED, `${i}`);
    await add('fine', 30);
    await add('after', 40, TIMED_OUT);
    const failed = await service.findFailed(organizationId, flowRunId);
    expect(failed.map((r) => r.loopIterationPath)).toEqual([null, '0', '1', '2', '3', '4']);
    expect(await service.findFailed(randomUUID(), flowRunId)).toEqual([]);
  });
});
