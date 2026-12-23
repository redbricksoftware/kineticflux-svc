import { runFlowTool } from '../run-flow.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';

function buildCtx(overrides: Partial<AssistToolContext['services']> = {}): AssistToolContext {
  return {
    organizationId: 'org-abc',
    actorUserId: 'user-xyz',
    flowId: 'flow-123',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {
        enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-aaa', status: RunStatusENUM.QUEUED }),
      } as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
      ...overrides,
    },
  };
}

describe('run_flow tool', () => {
  // SVC-TEST-139 / SVC-SEC-154: run_flow is the most consequential Assist tool. Its RBAC is
  // enforced only by the dispatcher's requiredPermissions gate (tools bypass the controller
  // PermissionsRESTGuard), so this assertion is the ONLY guard against silently deleting
  // FLOW_EXECUTE from the tool and letting a FLOW_READ user execute flows via Assist.
  it('requires FLOW_EXECUTE permission (SVC-TEST-139)', () => {
    expect(runFlowTool.requiredPermissions).toBe(PermissionENUM.FLOW_EXECUTE);
  });

  it('has the correct name and is not read-only', () => {
    expect(runFlowTool.name).toBe(AssistToolNameENUM.RUN_FLOW);
    expect(runFlowTool.mcpReadOnly).toBe(false);
  });

  it('calls runsEnqueue.enqueue with ASSIST trigger and context ids (test mode default)', async () => {
    const ctx = buildCtx();
    const result = (await runFlowTool.handler({ mode: 'test', inputs: undefined }, ctx)) as { flowRunId: string; status: string };

    const enqueueSvc = ctx.services.runsEnqueue as unknown as { enqueue: jest.Mock };
    expect(enqueueSvc.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-abc',
      flowId: 'flow-123',
      actorUserId: 'user-xyz',
      triggeredBy: RunTriggerENUM.ASSIST,
      inputs: undefined,
      mode: 'test',
      draftJustSaved: true,
      autoRetry: false,
    });
    expect(result).toEqual({ flowRunId: 'run-aaa', status: RunStatusENUM.QUEUED });
  });

  it('passes inputs through to enqueue when provided', async () => {
    const ctx = buildCtx();
    const inputs = { message: 'hello', count: 3 };
    await runFlowTool.handler({ mode: 'test', inputs }, ctx);

    const enqueueSvc = ctx.services.runsEnqueue as unknown as { enqueue: jest.Mock };
    expect(enqueueSvc.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs }));
  });

  it('saves the edits of the turn before a test run, and runs nothing when that fails', async () => {
    const ctx = buildCtx();
    const enqueue = (ctx.services.runsEnqueue as unknown as { enqueue: jest.Mock }).enqueue;
    const save = jest.fn().mockResolvedValue(undefined);
    await runFlowTool.handler({ mode: 'test' }, { ...ctx, saveWorkingFlow: save });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);

    enqueue.mockClear();
    save.mockRejectedValue(new Error('the flow is not valid'));
    await expect(runFlowTool.handler({ mode: 'test' }, { ...ctx, saveWorkingFlow: save })).rejects.toThrow('not valid');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('passes mode=prod through to enqueue', async () => {
    const ctx = buildCtx();
    await runFlowTool.handler({ mode: 'prod' }, ctx);

    const enqueueSvc = ctx.services.runsEnqueue as unknown as { enqueue: jest.Mock };
    expect(enqueueSvc.enqueue).toHaveBeenCalledWith(expect.objectContaining({ mode: 'prod' }));
  });

  // A test run asks only when a step changes something: see test-run.spec.ts.
  it('asks for a production run, and not for a test of a flow that does nothing', async () => {
    const ctx = buildCtx({ components: { listManifests: () => [] } });
    expect(await runFlowTool.consequenceFor?.({ mode: 'prod' }, ctx)).toBe('confirm');
    expect(await runFlowTool.consequenceFor?.({ mode: 'test' }, ctx)).toBeUndefined();
  });

  it('the card names the mode', async () => {
    const ctx = buildCtx({ components: { listManifests: () => [] } });
    const summary = await runFlowTool.resolveConfirmationSummary?.({ mode: 'prod' }, ctx);
    expect(summary?.title).toBe('Run flow');
    expect(summary?.detail).toContain('production');

    const summaryTest = await runFlowTool.resolveConfirmationSummary?.({ mode: 'test' }, ctx);
    expect(summaryTest?.detail).toContain('test');
  });

  it('returns flowRunId and status from the enqueued run', async () => {
    const ctx = buildCtx({
      runsEnqueue: {
        enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-bbb', status: RunStatusENUM.RUNNING }),
      } as unknown as AssistToolContext['services']['runsEnqueue'],
    });
    const result = (await runFlowTool.handler({ mode: 'test' }, ctx)) as { flowRunId: string; status: string };
    expect(result.flowRunId).toBe('run-bbb');
    expect(result.status).toBe(RunStatusENUM.RUNNING);
  });
});
