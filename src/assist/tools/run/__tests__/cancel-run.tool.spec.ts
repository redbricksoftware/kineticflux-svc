import { cancelRunTool } from '../cancel-run.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

const VALID_UUID = '00000000-0000-0000-0000-000000000005';

function buildCtx(cancelImpl: jest.Mock = jest.fn()): AssistToolContext {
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
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {
        cancel: cancelImpl,
      } as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('cancel_run tool', () => {
  it('has the correct name and is not read-only', () => {
    expect(cancelRunTool.name).toBe(AssistToolNameENUM.CANCEL_RUN);
    expect(cancelRunTool.mcpReadOnly).toBe(false);
  });

  it('requires FLOW_EXECUTE permission', () => {
    expect(cancelRunTool.requiredPermissions).toBe(PermissionENUM.FLOW_EXECUTE);
  });

  it('has consequence confirm', () => {
    expect(cancelRunTool.consequence).toBe('confirm');
  });

  it('confirmationSummary returns title "Cancel run" and detail including flowRunId', () => {
    const ctx = buildCtx();
    const summary = cancelRunTool.confirmationSummary?.({ flowRunId: VALID_UUID }, ctx);
    expect(summary?.title).toBe('Cancel run');
    expect(summary?.detail).toContain(VALID_UUID);
  });

  it('calls runsCancel.cancel with orgId and flowRunId', async () => {
    const cancel = jest.fn().mockResolvedValue({ flowRunId: VALID_UUID, status: RunStatusENUM.CANCELLED });
    const ctx = buildCtx(cancel);
    await cancelRunTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(cancel).toHaveBeenCalledWith('org-abc', VALID_UUID, 'user-xyz');
  });

  it('returns the result from runsCancel.cancel', async () => {
    const cancel = jest.fn().mockResolvedValue({ flowRunId: VALID_UUID, status: RunStatusENUM.CANCELLED });
    const ctx = buildCtx(cancel);
    const result = (await cancelRunTool.handler({ flowRunId: VALID_UUID }, ctx)) as { flowRunId: string; status: string };
    expect(result).toEqual({ flowRunId: VALID_UUID, status: RunStatusENUM.CANCELLED });
  });

  it('returns RUNNING status when the cancel race is lost (run already in flight)', async () => {
    const cancel = jest.fn().mockResolvedValue({ flowRunId: VALID_UUID, status: RunStatusENUM.RUNNING });
    const ctx = buildCtx(cancel);
    const result = (await cancelRunTool.handler({ flowRunId: VALID_UUID }, ctx)) as { status: string };
    expect(result.status).toBe(RunStatusENUM.RUNNING);
  });
});
