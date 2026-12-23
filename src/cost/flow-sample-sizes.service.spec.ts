import { FlowSampleSizesService } from './flow-sample-sizes.service.js';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { FLOW_OUTPUTS_KIND, type FlowRun, type FlowRunVertexResult } from '@kineticflux/shared-dto';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import type { Repository } from 'typeorm';

function makeService(runRepo: object, resultRepo: object): FlowSampleSizesService {
  return new FlowSampleSizesService(runRepo as unknown as Repository<FlowRun>, resultRepo as unknown as Repository<FlowRunVertexResult>);
}

// compute() builds a QueryBuilder so it can addSelect the select:false `result`
// column (H5). This stubs that QB to resolve `getOne()` with the given row.
function runRepoReturning(row: Partial<FlowRun> | null): { createQueryBuilder: jest.Mock } {
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(row),
  };
  return { createQueryBuilder: jest.fn().mockReturnValue(qb) };
}

/** `rows` is what the query over the vertex results gives: one per vertex (see the int-spec). */
function resultRepoReturning(rows: Array<{ vertexId: string; size: string; count: string; atLimit: boolean }>) {
  const qb = { select: jest.fn(), addSelect: jest.fn(), where: jest.fn(), andWhere: jest.fn(), groupBy: jest.fn(), getRawMany: jest.fn().mockResolvedValue(rows) };
  for (const step of [qb.select, qb.addSelect, qb.where, qb.andWhere, qb.groupBy]) step.mockReturnValue(qb);
  return { createQueryBuilder: jest.fn().mockReturnValue(qb), qb };
}

describe('FlowSampleSizesService.compute — basic sample sizes', () => {
  it('returns empty record when no successful run exists', async () => {
    const runRepo = runRepoReturning(null);
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1');
    expect(r).toEqual({ sampleSizesByVertexId: {}, sourcedFromRunId: null, sampleArrayLengthsByLoopVertexId: {}, atLimitVertexIds: [] });
  });

  it('returns sizes from vertex outputSummary.size', async () => {
    const runRepo = runRepoReturning({ flowRunId: 'r1', result: null, status: RunStatusENUM.SUCCEEDED });
    const resultRepo = resultRepoReturning([
      { vertexId: 'v1', size: '1234.0000', count: '1', atLimit: false },
      { vertexId: 'v2', size: '566.6667', count: '3', atLimit: false },
    ]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1');
    expect(r.sourcedFromRunId).toBe('r1');
    expect(r.sampleSizesByVertexId).toEqual({ v1: 1234, v2: 567 });
  });

  it('org-scopes the query over the vertex results with organizationId (W3 PATTERN-QUERYVALIDATE)', async () => {
    const runRepo = runRepoReturning({ flowRunId: 'r1', result: null, status: RunStatusENUM.SUCCEEDED });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    await svc.compute('org-abc', 'flow1');
    expect(resultRepo.qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('"organizationId" = :orgId'), { orgId: 'org-abc' });
  });
});

// svc-047-08: the runner records no size above 10,000.
describe('FlowSampleSizesService.compute — sizes at the limit of the runner', () => {
  it('takes the size from the output in the result of the run, and names the steps it is not there for', async () => {
    const runRepo = runRepoReturning({ flowRunId: 'r1', result: { outputs: { big: { rows: 'x'.repeat(500_000) }, body: { item: 'y' } } }, status: RunStatusENUM.SUCCEEDED });
    const resultRepo = resultRepoReturning([
      { vertexId: 'big', size: '10000', count: '1', atLimit: true },
      { vertexId: 'gone', size: '10000', count: '1', atLimit: true },
      // The result has the output of one of its iterations only.
      { vertexId: 'body', size: '5050', count: '2', atLimit: true },
    ]);
    const r = await makeService(runRepo, resultRepo).compute('org1', 'flow1');
    expect(r.sampleSizesByVertexId).toEqual({ big: 500_011, gone: 10_000, body: 5050 });
    expect(r.atLimitVertexIds).toEqual(['gone', 'body']);
  });
});

describe('FlowSampleSizesService.compute — sampleArrayLengthsByLoopVertexId', () => {
  function loopFlow(extra: { itemsPath?: string; itemsEdge?: boolean } = {}): FlowGraph {
    const { itemsPath = '', itemsEdge = true } = extra;
    return {
      nodes: [
        { id: 'upstream', position: { x: 0, y: 0 }, data: { componentId: 'some.component' } },
        { id: 'loop1', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', itemsPath } },
      ],
      edges: itemsEdge ? [{ id: 'e1', source: 'upstream', sourceHandle: 'rows', target: 'loop1', targetHandle: 'items' }] : [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  it('emits array length keyed by Loop vertex id when the wired output is an array', async () => {
    const upstreamOutput = { rows: [{ id: 1 }, { id: 2 }, { id: 3 }], count: 3 };
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { outputs: { upstream: upstreamOutput } },
      status: RunStatusENUM.SUCCEEDED,
    });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1', loopFlow());
    expect(r.sampleArrayLengthsByLoopVertexId['loop1']).toBe(3);
  });

  it('walks dot path into the wired output when itemsPath is non-empty', async () => {
    const upstreamOutput = { rows: { data: ['a', 'b', 'c', 'd'] } };
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { outputs: { upstream: upstreamOutput } },
      status: RunStatusENUM.SUCCEEDED,
    });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1', loopFlow({ itemsPath: 'data' }));
    expect(r.sampleArrayLengthsByLoopVertexId['loop1']).toBe(4);
  });

  it('takes nothing from the result of a run that ended in a FlowReturn: its outputs are named by the flow, not by its steps', async () => {
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { kind: FLOW_OUTPUTS_KIND, outputs: { upstream: { rows: [1, 2, 3] } } },
      status: RunStatusENUM.SUCCEEDED,
    });
    const svc = makeService(runRepo, resultRepoReturning([]));
    const r = await svc.compute('org1', 'flow1', loopFlow());
    expect(r.sampleArrayLengthsByLoopVertexId).toEqual({});
  });

  it('does not emit an entry when the resolved value is not an array', async () => {
    const upstreamOutput = { rows: { notAnArray: 42 } };
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { outputs: { upstream: upstreamOutput } },
      status: RunStatusENUM.SUCCEEDED,
    });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1', loopFlow({ itemsPath: 'notAnArray' }));
    expect(r.sampleArrayLengthsByLoopVertexId['loop1']).toBeUndefined();
  });

  it('does not emit an entry when there is no prior-run output for the upstream vertex', async () => {
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { outputs: {} }, // upstream not present
      status: RunStatusENUM.SUCCEEDED,
    });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1', loopFlow());
    expect(r.sampleArrayLengthsByLoopVertexId['loop1']).toBeUndefined();
  });

  it('does not emit an entry when there is no inbound items edge for the Loop', async () => {
    const upstreamOutput = { rows: [1, 2, 3] };
    const runRepo = runRepoReturning({
      flowRunId: 'r1',
      result: { outputs: { upstream: upstreamOutput } },
      status: RunStatusENUM.SUCCEEDED,
    });
    const resultRepo = resultRepoReturning([]);
    const svc = makeService(runRepo, resultRepo);
    const r = await svc.compute('org1', 'flow1', loopFlow({ itemsEdge: false }));
    expect(r.sampleArrayLengthsByLoopVertexId['loop1']).toBeUndefined();
  });
});

describe('FlowSampleSizesService.computeArrayLengths — unit (direct)', () => {
  const svc = makeService({}, {});

  it('handles nested dot path (e.g. "response.items")', () => {
    const flowData: FlowGraph = {
      nodes: [
        { id: 'up', position: { x: 0, y: 0 }, data: { componentId: 'x' } },
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', itemsPath: 'response.items' } },
      ],
      edges: [{ id: 'e1', source: 'up', sourceHandle: 'body', target: 'loop', targetHandle: 'items' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const outputs = new Map<string, unknown>([['up', { body: { response: { items: [1, 2] } } }]]);
    const r = svc.computeArrayLengths(flowData, outputs);
    expect(r['loop']).toBe(2);
  });

  it('returns empty object when no loop nodes exist', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'x', position: { x: 0, y: 0 }, data: { componentId: 'something.else' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc.computeArrayLengths(flowData, new Map());
    expect(r).toEqual({});
  });
});
