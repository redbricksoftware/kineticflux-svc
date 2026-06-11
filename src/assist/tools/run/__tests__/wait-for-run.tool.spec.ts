import { waitForRunTool } from '../wait-for-run.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';

function buildCtx(get: jest.Mock): AssistToolContext {
  return {
    organizationId: 'org-abc',
    actorUserId: 'u1',
    flowId: 'flow-1',
    conversationId: 'c1',
    messageId: 'm1',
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
      runsEnqueue: {} as never,
      runsQuery: { get } as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as never,
      runsCancel: {} as never,
      runInspector: {} as never,
    },
  };
}

describe('wait_for_run tool', () => {
  it('is read-only with the MCP invariant fields + FLOW_READ', () => {
    expect(waitForRunTool.name).toBe(AssistToolNameENUM.WAIT_FOR_RUN);
    expect(waitForRunTool.mcpReadOnly).toBe(true);
    expect(waitForRunTool.mcpPermissions).toBe(PermissionENUM.FLOW_READ);
    expect(waitForRunTool.mcpExtraInputSchema).toBeDefined();
    expect(waitForRunTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });
  it('returns finished:true immediately when already terminal', async () => {
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.FAILED, error: { message: 'boom' } });
    const out = await waitForRunTool.handler({ flowRunId: 'r1' }, buildCtx(get));
    // svc-07-F1: flowId is now passed as third arg.
    expect(get).toHaveBeenCalledWith('org-abc', 'r1', { flowId: 'flow-1' });
    expect(out).toEqual({ flowRunId: 'r1', status: RunStatusENUM.FAILED, finished: true, hasError: true, timedOut: false });
  });
  it('polls until terminal', async () => {
    const get = jest.fn().mockResolvedValueOnce({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, error: null }).mockResolvedValueOnce({ flowRunId: 'r1', status: RunStatusENUM.SUCCEEDED, error: null });
    const out = (await waitForRunTool.handler({ flowRunId: 'r1', timeoutMs: 5000 }, buildCtx(get))) as {
      flowRunId: string;
      status: string;
      finished: boolean;
      hasError: boolean;
      timedOut: boolean;
    };
    expect(out.finished).toBe(true);
    expect(out.status).toBe(RunStatusENUM.SUCCEEDED);
    expect(get).toHaveBeenCalledTimes(2);
  }, 10_000);
  it('returns timedOut:true when never terminal before the deadline', async () => {
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, error: null });
    const out = await waitForRunTool.handler({ flowRunId: 'r1', timeoutMs: 1000 }, buildCtx(get));
    expect(out).toEqual({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, finished: false, hasError: false, timedOut: true });
  }, 10_000);
});
