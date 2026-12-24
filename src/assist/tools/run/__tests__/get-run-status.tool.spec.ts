import { getRunStatusTool } from '../get-run-status.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

const VALID_UUID = '00000000-0000-0000-0000-000000000002';

function buildCtx(getStatus: jest.Mock = jest.fn()): AssistToolContext {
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
      runsQuery: {
        getStatus,
      } as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('get_run_status tool', () => {
  it('has the correct name and is read-only', () => {
    expect(getRunStatusTool.name).toBe(AssistToolNameENUM.GET_RUN_STATUS);
    expect(getRunStatusTool.mcpReadOnly).toBe(true);
  });

  it('requires FLOW_READ permission', () => {
    expect(getRunStatusTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });

  it('has no consequence', () => {
    expect(getRunStatusTool.consequence).toBeUndefined();
    // read-only tools have no consequenceFor
    const tool = getRunStatusTool as unknown as { consequenceFor?: unknown };
    expect(tool.consequenceFor).toBeUndefined();
  });

  // What it returns, and that no output is among it, is held by the spec of runsQuery.getStatus (svc-097-06).
  it('returns runsQuery.getStatus of the declared flow', async () => {
    const progress = { flowRunId: VALID_UUID, status: RunStatusENUM.FAILED, startedAt: new Date('2026-01-01T00:00:00Z'), finishedAt: null, hasError: true };
    const getStatus = jest.fn().mockResolvedValue(progress);
    // svc-07-F1: flowId is the third argument, for flow-scoped run lookups.
    expect(await getRunStatusTool.handler({ flowRunId: VALID_UUID }, buildCtx(getStatus))).toEqual(progress);
    expect(getStatus).toHaveBeenCalledWith('org-abc', VALID_UUID, { flowId: 'flow-123' });
  });
});
