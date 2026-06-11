import { getRunStatusTool } from '../get-run-status.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

const VALID_UUID = '00000000-0000-0000-0000-000000000002';

function buildCtx(getImpl: jest.Mock = jest.fn()): AssistToolContext {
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
        get: getImpl,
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

  it('calls runsQuery.get with orgId and flowRunId', async () => {
    const get = jest.fn().mockResolvedValue({
      flowRunId: VALID_UUID,
      status: RunStatusENUM.RUNNING,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      finishedAt: null,
      error: null,
    });
    const ctx = buildCtx(get);
    await getRunStatusTool.handler({ flowRunId: VALID_UUID }, ctx);
    // svc-07-F1: flowId is now passed as the third arg for flow-scoped run lookups.
    expect(get).toHaveBeenCalledWith('org-abc', VALID_UUID, { flowId: 'flow-123' });
  });

  it('returns projected fields only (no flowSnapshot/result/inputs)', async () => {
    const get = jest.fn().mockResolvedValue({
      flowRunId: VALID_UUID,
      status: RunStatusENUM.SUCCEEDED,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      finishedAt: new Date('2026-01-01T00:01:00Z'),
      error: null,
      flowSnapshot: { nodes: ['huge payload'] },
      result: { outputs: { v1: 'big data' } },
      inputs: { secret: 'raw-value' },
    });
    const ctx = buildCtx(get);
    const result = (await getRunStatusTool.handler({ flowRunId: VALID_UUID }, ctx)) as Record<string, unknown>;
    expect(result).toEqual({
      flowRunId: VALID_UUID,
      status: RunStatusENUM.SUCCEEDED,
      startedAt: expect.any(Date) as Date,
      finishedAt: expect.any(Date) as Date,
      hasError: false,
    });
    expect(result).not.toHaveProperty('flowSnapshot');
    expect(result).not.toHaveProperty('result');
    expect(result).not.toHaveProperty('inputs');
  });

  it('sets hasError to true when run has an error', async () => {
    const get = jest.fn().mockResolvedValue({
      flowRunId: VALID_UUID,
      status: RunStatusENUM.FAILED,
      startedAt: new Date(),
      finishedAt: new Date(),
      error: { message: 'vertex failed', code: 'VERTEX_FAILED' },
    });
    const ctx = buildCtx(get);
    const result = (await getRunStatusTool.handler({ flowRunId: VALID_UUID }, ctx)) as { hasError: boolean };
    expect(result.hasError).toBe(true);
  });

  it('sets hasError to false when run has no error', async () => {
    const get = jest.fn().mockResolvedValue({
      flowRunId: VALID_UUID,
      status: RunStatusENUM.QUEUED,
      startedAt: null,
      finishedAt: null,
      error: null,
    });
    const ctx = buildCtx(get);
    const result = (await getRunStatusTool.handler({ flowRunId: VALID_UUID }, ctx)) as { hasError: boolean };
    expect(result.hasError).toBe(false);
  });
});
