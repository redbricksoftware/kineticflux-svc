import { runFlowByIdTool } from '../run-flow-by-id.tool.js';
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
  };
}

const FLOW_ID = '11111111-1111-1111-1111-111111111111';

const currentVersion = jest.fn().mockResolvedValue({ flowVersionId: 'v-1', graph: { nodes: [], edges: [] } });
const fakeRun = {
  flowRunId: 'run-1',
  status: RunStatusENUM.QUEUED,
};

describe('run_flow_by_id org tool', () => {
  it('has the correct name', () => {
    expect(runFlowByIdTool.name).toBe(AssistToolNameENUM.RUN_FLOW_BY_ID);
  });

  it('surfaces deep-equals [org]', () => {
    expect(runFlowByIdTool.surfaces).toEqual(['org']);
  });

  it('requires FLOW_EXECUTE permission', () => {
    expect(runFlowByIdTool.requiredPermissions).toBe(PermissionENUM.FLOW_EXECUTE);
  });

  // A test run asks only when a step changes something: see test-run.spec.ts.
  it('asks for a production run', async () => {
    expect(await runFlowByIdTool.consequenceFor!({ flowId: FLOW_ID, mode: 'prod' }, buildCtx())).toBe('confirm');
  });

  it('calls findOne for org-guard then enqueue and returns flowRunId + status', async () => {
    const findOne = jest.fn().mockResolvedValue({ flowId: FLOW_ID, name: 'My Flow' });
    const enqueue = jest.fn().mockResolvedValue(fakeRun);
    const ctx = buildCtx({
      services: {
        ...buildCtx().services,
        flows: { findOne, currentVersion },
        runsEnqueue: { enqueue } as unknown as AssistToolContext['services']['runsEnqueue'],
      },
    });
    const result = await runFlowByIdTool.handler({ flowId: FLOW_ID, mode: 'test' }, ctx);
    expect(findOne).toHaveBeenCalledWith('org-1', FLOW_ID);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1', flowId: FLOW_ID, mode: 'test', expectedVersionId: 'v-1', autoRetry: false }));
    expect(result).toEqual({ flowRunId: 'run-1', status: RunStatusENUM.QUEUED });
  });

  it('propagates NotFoundException from findOne (org-guard)', async () => {
    const findOne = jest.fn().mockRejectedValue(new Error('Flow not found'));
    const enqueue = jest.fn();
    const ctx = buildCtx({
      services: {
        ...buildCtx().services,
        flows: { findOne, currentVersion },
        runsEnqueue: { enqueue } as unknown as AssistToolContext['services']['runsEnqueue'],
      },
    });
    await expect(runFlowByIdTool.handler({ flowId: FLOW_ID, mode: 'test' }, ctx)).rejects.toThrow('Flow not found');
    expect(enqueue).not.toHaveBeenCalled();
  });

  // SVC-SEC-172: the confirmation card resolves the flow's real NAME (org-scoped) BEFORE the
  // gate, so a hallucinated/injected flowId pointing at a DIFFERENT same-org flow can't sail
  // through — the user sees a recognizable name, not just an opaque model-supplied UUID.
  it('resolveConfirmationSummary resolves the flow name server-side and renders name + id', async () => {
    const findOne = jest.fn().mockResolvedValue({ flowId: FLOW_ID, name: 'Nightly Sync' });
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { findOne } } });
    const summary = await runFlowByIdTool.resolveConfirmationSummary?.({ flowId: FLOW_ID, mode: 'prod' }, ctx);
    expect(findOne).toHaveBeenCalledWith('org-1', FLOW_ID);
    expect(summary?.detail).toContain('Nightly Sync');
    expect(summary?.detail).toContain(FLOW_ID);
    expect(summary?.detail).toContain('production');
  });

  it('resolveConfirmationSummary falls back to the bare id if name resolution fails', async () => {
    const findOne = jest.fn().mockRejectedValue(new Error('not found'));
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { findOne, currentVersion }, components: { listManifests: () => [] } } });
    const summary = await runFlowByIdTool.resolveConfirmationSummary?.({ flowId: FLOW_ID, mode: 'test' }, ctx);
    expect(summary?.detail).toContain(FLOW_ID);
  });
});
