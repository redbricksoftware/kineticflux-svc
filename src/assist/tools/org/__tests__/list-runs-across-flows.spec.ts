import { listRunsAcrossFlowsTool } from '../list-runs-across-flows.tool.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import type { AssistToolContext } from '../../types.js';

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'u-1',
    conversationId: 'c-1',
    messageId: 'm-1',
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as AssistToolContext['services']['runsCancel'],
      runInspector: {} as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  } as never;
}

const fakeRun = {
  flowRunId: 'run-1',
  flowId: 'flow-1',
  status: RunStatusENUM.COMPLETED,
  enqueuedAt: new Date('2026-01-01T00:00:00Z'),
  finishedAt: new Date('2026-01-01T00:01:00Z'),
};

describe('list_runs_across_flows org tool', () => {
  it('has the correct name', () => {
    expect(listRunsAcrossFlowsTool.name).toBe(AssistToolNameENUM.LIST_RUNS_ACROSS_FLOWS);
  });

  it('surfaces deep-equals [org]', () => {
    expect(listRunsAcrossFlowsTool.surfaces).toEqual(['org']);
  });

  it('requires FLOW_READ permission', () => {
    expect(listRunsAcrossFlowsTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });

  it('has no consequence', () => {
    expect(listRunsAcrossFlowsTool.consequence).toBeUndefined();
    expect(listRunsAcrossFlowsTool.consequenceFor).toBeUndefined();
  });

  it('calls runsQuery.list with orgId and query params and projects the rows', async () => {
    const list = jest.fn().mockResolvedValue([fakeRun]);
    const ctx = buildCtx({
      services: {
        ...buildCtx().services,
        runsQuery: { list } as unknown as AssistToolContext['services']['runsQuery'],
      },
    });
    const result = await listRunsAcrossFlowsTool.handler({ limit: 20 }, ctx);
    expect(list).toHaveBeenCalledWith('org-1', { flowId: undefined, status: undefined, limit: 20 });
    expect(result).toEqual([
      {
        flowRunId: 'run-1',
        flowId: 'flow-1',
        status: RunStatusENUM.COMPLETED,
        enqueuedAt: fakeRun.enqueuedAt,
        finishedAt: fakeRun.finishedAt,
      },
    ]);
  });

  it('passes optional flowId and status filters', async () => {
    const list = jest.fn().mockResolvedValue([]);
    const ctx = buildCtx({
      services: {
        ...buildCtx().services,
        runsQuery: { list } as unknown as AssistToolContext['services']['runsQuery'],
      },
    });
    await listRunsAcrossFlowsTool.handler({ flowId: 'flow-abc', status: RunStatusENUM.FAILED, limit: 5 }, ctx);
    expect(list).toHaveBeenCalledWith('org-1', { flowId: 'flow-abc', status: RunStatusENUM.FAILED, limit: 5 });
  });
});
