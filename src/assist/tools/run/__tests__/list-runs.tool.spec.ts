import { listRunsTool } from '../list-runs.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

function buildCtx(listImpl: jest.Mock = jest.fn()): AssistToolContext {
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
        list: listImpl,
      } as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('list_runs tool', () => {
  it('has the correct name and is read-only', () => {
    expect(listRunsTool.name).toBe(AssistToolNameENUM.LIST_RUNS);
    expect(listRunsTool.mcpReadOnly).toBe(true);
  });

  it('requires FLOW_READ permission', () => {
    expect(listRunsTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });

  it('has no consequence', () => {
    expect(listRunsTool.consequence).toBeUndefined();
    const tool = listRunsTool as unknown as { consequenceFor?: unknown };
    expect(tool.consequenceFor).toBeUndefined();
  });

  it('forces flowId from ctx (caller cannot list another flow runs)', async () => {
    const list = jest.fn().mockResolvedValue([]);
    const ctx = buildCtx(list);
    await listRunsTool.handler({ limit: 10 }, ctx);
    expect(list).toHaveBeenCalledWith('org-abc', expect.objectContaining({ flowId: 'flow-123' }));
  });

  it('passes status filter when provided', async () => {
    const list = jest.fn().mockResolvedValue([]);
    const ctx = buildCtx(list);
    await listRunsTool.handler({ status: RunStatusENUM.FAILED, limit: 5 }, ctx);
    expect(list).toHaveBeenCalledWith('org-abc', expect.objectContaining({ status: RunStatusENUM.FAILED, limit: 5, flowId: 'flow-123' }));
  });

  it('uses default limit of 20 when not specified (Zod default applied by dispatcher parse)', () => {
    // The dispatcher calls inputSchema.parse(input) before invoking the handler,
    // so by the time handler is called, limit is already defaulted to 20 by Zod.
    // Verify the schema's default is 20:
    const parsed = listRunsTool.inputSchema.parse({});
    expect((parsed as { limit: number }).limit).toBe(20);
  });

  it('returns projected fields (flowRunId, status, enqueuedAt, finishedAt) only', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const list = jest.fn().mockResolvedValue([
      {
        flowRunId: 'run-1',
        status: RunStatusENUM.SUCCEEDED,
        enqueuedAt: now,
        finishedAt: now,
        error: { code: 'ignored' },
        flowSnapshot: { nodes: [] },
      },
    ]);
    const ctx = buildCtx(list);
    const result = (await listRunsTool.handler({ limit: 20 }, ctx)) as Array<Record<string, unknown>>;
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      flowRunId: 'run-1',
      status: RunStatusENUM.SUCCEEDED,
      enqueuedAt: now,
      finishedAt: now,
    });
    expect(result[0]).not.toHaveProperty('error');
    expect(result[0]).not.toHaveProperty('flowSnapshot');
  });

  it('returns empty array when no runs exist', async () => {
    const list = jest.fn().mockResolvedValue([]);
    const ctx = buildCtx(list);
    const result = await listRunsTool.handler({ limit: 20, status: undefined }, ctx);
    expect(result).toEqual([]);
  });
});
