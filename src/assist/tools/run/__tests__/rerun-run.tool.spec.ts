import { rerunRunTool } from '../rerun-run.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

const VALID_UUID = '00000000-0000-0000-0000-000000000004';

function buildCtx(rerunImpl: jest.Mock = jest.fn()): AssistToolContext {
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
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {
        rerun: rerunImpl,
      } as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('rerun_run tool', () => {
  it('has the correct name and is not read-only', () => {
    expect(rerunRunTool.name).toBe(AssistToolNameENUM.RERUN_RUN);
    expect(rerunRunTool.mcpReadOnly).toBe(false);
  });

  it('requires FLOW_EXECUTE permission', () => {
    expect(rerunRunTool.requiredPermissions).toBe(PermissionENUM.FLOW_EXECUTE);
  });

  it('has consequence confirm', () => {
    expect(rerunRunTool.consequence).toBe('confirm');
  });

  it('confirmationSummary returns title and detail including flowRunId', () => {
    const ctx = buildCtx();
    const summary = rerunRunTool.confirmationSummary?.({ flowRunId: VALID_UUID }, ctx);
    expect(summary?.title).toBe('Re-run');
    expect(summary?.detail).toContain(VALID_UUID);
  });

  it('calls runsRerun.rerun with orgId, flowRunId, inputs, and actorUserId', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-id', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    const inputs = { key: 'value' };
    await rerunRunTool.handler({ flowRunId: VALID_UUID, inputs }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs }, 'user-xyz', { autoRetry: false });
  });

  it('passes inputs as undefined when not provided', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-id', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs: undefined }, 'user-xyz', { autoRetry: false });
  });

  it('returns flowRunId and status from the rerun result', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-xyz', status: RunStatusENUM.RUNNING });
    const ctx = buildCtx(rerun);
    const result = (await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx)) as { flowRunId: string; status: string };
    expect(result).toEqual({ flowRunId: 'new-run-xyz', status: RunStatusENUM.RUNNING });
  });

  it('threads actorUserId from ctx to runsRerun', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'r', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, expect.any(Object), 'user-xyz', { autoRetry: false });
  });
});
