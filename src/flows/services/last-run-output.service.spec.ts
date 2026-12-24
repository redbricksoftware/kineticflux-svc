import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, FlowRunVertexResult, RunStatusENUM } from '@kineticflux/shared-dto';
import { LastRunOutputService } from './last-run-output.service.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = 'flow-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VERTEX_ID = 'vertex-1';
const RUN_ID = 'run-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const makeReadRunsRepo = (run: Partial<FlowRun> | null) => {
  const findOne = jest.fn() as jest.Mock<Promise<Partial<FlowRun> | null>, [{ where?: Record<string, unknown> }]>;
  findOne.mockResolvedValue(run);
  return { findOne };
};

const makeReadResultsRepo = (result: Partial<FlowRunVertexResult> | null) => {
  const qb: Record<string, jest.Mock> = {
    select: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    getOne: jest.fn().mockResolvedValue(result),
  };
  // Make fluent chaining work
  qb.select.mockReturnValue(qb);
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  qb.orderBy.mockReturnValue(qb);
  qb.limit.mockReturnValue(qb);
  return {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    _qb: qb,
  };
};

describe('LastRunOutputService', () => {
  async function buildService(run: Partial<FlowRun> | null, result: Partial<FlowRunVertexResult> | null) {
    const readRunsRepo = makeReadRunsRepo(run);
    const readResultsRepoObj = makeReadResultsRepo(result);

    const module: TestingModule = await Test.createTestingModule({
      providers: [LastRunOutputService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: readRunsRepo }, { provide: getRepositoryToken(FlowRunVertexResult, 'read'), useValue: readResultsRepoObj }],
    }).compile();

    return {
      svc: module.get<LastRunOutputService>(LastRunOutputService),
      readRunsRepo,
      readResultsRepo: readResultsRepoObj,
    };
  }

  it('returns outputJson and runId from the most recent SUCCEEDED run', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const fakeResult: Partial<FlowRunVertexResult> = {
      flowRunVertexResultId: 'vr-1',
      outputPayload: { key: 'value' },
    };
    const { svc, readRunsRepo } = await buildService(fakeRun, fakeResult);

    const dto = await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);

    expect(dto.runId).toBe(RUN_ID);
    expect(dto.outputJson).toEqual({ key: 'value' });
    expect(dto.runEndedAt).toBe('2026-05-24T12:00:00.000Z');

    // Verify org-scoping in the run query
    const findOneArg = readRunsRepo.findOne.mock.calls[0][0];
    expect(findOneArg.where).toMatchObject({ organizationId: ORG, flowId: FLOW_ID, status: RunStatusENUM.SUCCEEDED });
  });

  it('returns all-null when no SUCCEEDED run exists', async () => {
    const { svc } = await buildService(null, null);
    const dto = await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);
    expect(dto).toEqual({ outputJson: null, runId: null, runEndedAt: null });
  });

  it('returns null outputJson when vertex not found in the completed run', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const { svc } = await buildService(fakeRun, null);
    const dto = await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);
    expect(dto.runId).toBe(RUN_ID);
    expect(dto.outputJson).toBeNull();
  });

  it('does not give the note about an output that was too large as the output', async () => {
    const run: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const outputOf = async (outputPayload: Record<string, unknown>) => (await buildService(run, { outputPayload })).svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);
    const note = { truncated: true, note: 'Too large to keep for the run history (99 bytes).' };
    expect(await outputOf(note)).toMatchObject({ outputJson: null, runId: RUN_ID, notKept: { everything: true, fields: [] } });
    expect(await outputOf({ body: note, status: 200 })).toMatchObject({ outputJson: { status: 200 }, notKept: { everything: false, fields: ['body'] } });
    // What only looks like it is an output.
    expect(await outputOf({ ...note, rows: [] })).toEqual({ outputJson: { ...note, rows: [] }, runId: RUN_ID, runEndedAt: '2026-05-24T12:00:00.000Z' });
  });

  it('filters the result query by organizationId', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const fakeResult: Partial<FlowRunVertexResult> = { flowRunVertexResultId: 'vr-1', outputPayload: {} };
    const { svc, readResultsRepo } = await buildService(fakeRun, fakeResult);

    await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);

    const qb = readResultsRepo._qb;
    // andWhere should be called with orgId predicate
    const andWhereCalls = qb.andWhere.mock.calls.map((c: unknown[]) => c[0]);
    expect(andWhereCalls).toContain('vr.organizationId = :orgId');
  });

  it('filters the result query by vertexId', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const fakeResult: Partial<FlowRunVertexResult> = { flowRunVertexResultId: 'vr-1', outputPayload: {} };
    const { svc, readResultsRepo } = await buildService(fakeRun, fakeResult);

    await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);

    const qb = readResultsRepo._qb;
    const andWhereCalls = qb.andWhere.mock.calls.map((c: unknown[]) => c[0]);
    expect(andWhereCalls).toContain('vr.vertexId = :vertexId');
  });

  it('orders by iterationIndex DESC limit 1 so a loop vertex returns its final iteration (M14)', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const fakeResult: Partial<FlowRunVertexResult> = { flowRunVertexResultId: 'vr-last', outputPayload: { iter: 'last' } };
    const { svc, readResultsRepo } = await buildService(fakeRun, fakeResult);

    await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);

    const qb = readResultsRepo._qb;
    expect(qb.orderBy).toHaveBeenCalledWith('vr.iterationIndex', 'DESC');
    expect(qb.limit).toHaveBeenCalledWith(1);
  });

  it('handles null outputPayload on result row', async () => {
    const fakeRun: Partial<FlowRun> = { flowRunId: RUN_ID, finishedAt: new Date('2026-05-24T12:00:00Z') };
    const fakeResult: Partial<FlowRunVertexResult> = { flowRunVertexResultId: 'vr-1', outputPayload: null };
    const { svc } = await buildService(fakeRun, fakeResult);
    const dto = await svc.getLastRunOutput(ORG, FLOW_ID, VERTEX_ID);
    expect(dto.outputJson).toBeNull();
    expect(dto.runId).toBe(RUN_ID);
  });
});
