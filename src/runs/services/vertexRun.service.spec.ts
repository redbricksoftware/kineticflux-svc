import { GatewayTimeoutException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { FLOW_OUTPUTS_KIND, type FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { RunTerminalWaiter, type TerminalOutcome } from './runTerminalWaiter.service.js';
import { VertexRunService } from './vertexRun.service.js';

const RUN_ID = '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10';

describe('VertexRunService', () => {
  let service: VertexRunService;
  let enqueue: { enqueueSingleVertex: jest.Mock<Promise<FlowRun>, [unknown]> };
  let waiter: { waitForTerminal: jest.Mock<Promise<TerminalOutcome>, [string, string, number]> };

  /** Terminal outcome the waiter hands back for a run that produced `output` for `v1`. */
  const succeededWith = (output: unknown): TerminalOutcome => ({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { outputs: { v1: output } }, error: null });

  beforeEach(async () => {
    delete process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
    enqueue = { enqueueSingleVertex: jest.fn<Promise<FlowRun>, [unknown]>().mockResolvedValue({ flowRunId: RUN_ID } as FlowRun) };
    waiter = { waitForTerminal: jest.fn<Promise<TerminalOutcome>, [string, string, number]>().mockResolvedValue(succeededWith({ value: 'hi' })) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [VertexRunService, { provide: RunsEnqueueService, useValue: enqueue }, { provide: RunTerminalWaiter, useValue: waiter }],
    }).compile();

    service = moduleRef.get(VertexRunService);
  });

  afterAll(() => {
    delete process.env.VERTEX_RUN_SYNC_TIMEOUT_MS;
  });

  it('delegates execution to the worker rather than running the component in-process', async () => {
    await service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' }, 'user-3');

    expect(enqueue.enqueueSingleVertex).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      vertexId: 'v1',
      inputs: { value: 'hi' },
      actorUserId: 'user-3',
    });
  });

  it('returns the vertex output from the terminal run row', async () => {
    const out = await service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' }, 'user-3');

    expect(out).toEqual({
      vertexId: 'v1',
      flowRunId: RUN_ID,
      status: RunStatusENUM.SUCCEEDED,
      output: { value: 'hi' },
      error: null,
    });
  });

  it('waits org-scoped on the run it just enqueued', async () => {
    await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(waiter.waitForTerminal).toHaveBeenCalledWith(RUN_ID, 'org-1', 60_000);
  });

  it('returns a component failure as DATA, not as an HTTP error', async () => {
    waiter.waitForTerminal.mockResolvedValue({
      state: 'terminal',
      status: RunStatusENUM.FAILED,
      result: null,
      error: { type: 'ComponentExecutionError', message: 'boom' },
    });

    const out = await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(out).toEqual({
      vertexId: 'v1',
      flowRunId: RUN_ID,
      status: RunStatusENUM.FAILED,
      output: null,
      error: { type: 'ComponentExecutionError', message: 'boom' },
    });
  });

  it('accepts the svc-side {errorType,errorMessage} error shape as well as the engine {type,message} one', async () => {
    waiter.waitForTerminal.mockResolvedValue({
      state: 'terminal',
      status: RunStatusENUM.TIMED_OUT,
      result: null,
      error: { errorType: 'RunTimeout', errorMessage: 'exceeded 30s' },
    });

    const out = await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(out.error).toEqual({ type: 'RunTimeout', message: 'exceeded 30s' });
  });

  it('never leaks a non-string error field out of the raw jsonb', async () => {
    waiter.waitForTerminal.mockResolvedValue({
      state: 'terminal',
      status: RunStatusENUM.FAILED,
      result: null,
      error: { type: { nested: 'object' }, message: ['not', 'a', 'string'] },
    });

    const out = await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(out.error).toEqual({ type: null, message: null });
  });

  it('throws 504 VERTEX_RUN_TIMEOUT carrying the flowRunId when the wait deadlines out', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'timeout' });

    await expect(service.runVertex('org-1', 'flow-1', 'v1', {})).rejects.toThrow(GatewayTimeoutException);
    await expect(service.runVertex('org-1', 'flow-1', 'v1', {})).rejects.toMatchObject({
      status: 504,
      response: { code: 'VERTEX_RUN_TIMEOUT', flowRunId: RUN_ID },
    });
  });

  it('surfaces the FLOW_OUTPUTS envelope whole when the vertex is a FlowReturn terminator', async () => {
    // The worker substitutes the typed-outputs envelope for the per-vertex map
    // in that case; its `outputs` is keyed by declared output NAME, so indexing
    // it by vertex id would wrongly yield null.
    const envelope = { kind: FLOW_OUTPUTS_KIND, outputs: { total: 42 } };
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: envelope, error: null });

    const out = await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(out.output).toEqual(envelope);
  });

  it('yields a null output rather than throwing when the run result has no entry for the vertex', async () => {
    waiter.waitForTerminal.mockResolvedValue({ state: 'terminal', status: RunStatusENUM.SUCCEEDED, result: { outputs: {} }, error: null });

    const out = await service.runVertex('org-1', 'flow-1', 'v1', {});

    expect(out).toMatchObject({ status: RunStatusENUM.SUCCEEDED, output: null });
  });

  it('propagates enqueue-time guard failures untouched (flow missing / cross-org / disabled)', async () => {
    enqueue.enqueueSingleVertex.mockRejectedValue(new NotFoundException('Flow not found: flow-1'));

    await expect(service.runVertex('org-x', 'flow-1', 'v1', {})).rejects.toThrow(NotFoundException);
    expect(waiter.waitForTerminal).not.toHaveBeenCalled();
  });

  describe('VERTEX_RUN_SYNC_TIMEOUT_MS', () => {
    it.each([
      ['honors a valid override', '5000', 5_000],
      ['clamps below the floor', '10', 1_000],
      ['clamps above the ceiling', '999999999', 300_000],
      ['falls back on a non-numeric value', 'not-a-number', 60_000],
      ['falls back on a non-positive value', '0', 60_000],
    ])('%s', async (_label, envValue, expected) => {
      process.env.VERTEX_RUN_SYNC_TIMEOUT_MS = envValue;

      await service.runVertex('org-1', 'flow-1', 'v1', {});

      expect(waiter.waitForTerminal).toHaveBeenCalledWith(RUN_ID, 'org-1', expected);
    });
  });
});
