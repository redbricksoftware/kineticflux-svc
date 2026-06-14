import { startFlowBuildTool } from '../start-flow-build.tool.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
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

describe('start_flow_build org tool', () => {
  it('has the correct name', () => {
    expect(startFlowBuildTool.name).toBe(AssistToolNameENUM.START_FLOW_BUILD);
  });

  it('surfaces deep-equals [org]', () => {
    expect(startFlowBuildTool.surfaces).toEqual(['org']);
  });

  it('requires FLOW_EDIT permission', () => {
    expect(startFlowBuildTool.requiredPermissions).toBe(PermissionENUM.FLOW_EDIT);
  });

  it('has no consequence', () => {
    expect(startFlowBuildTool.consequence).toBeUndefined();
    expect(startFlowBuildTool.consequenceFor).toBeUndefined();
  });

  it('calls flows.create with orgId, {name}, actorUserId and returns {flowId, name, seedPrompt}', async () => {
    const create = jest.fn().mockResolvedValue({ flowId: 'f-new', name: 'My New Flow' });
    const ctx = buildCtx({
      services: { ...buildCtx().services, flows: { create } },
    });
    const result = await startFlowBuildTool.handler(
      { name: 'My New Flow', seedPrompt: 'Build a flow that syncs Slack messages to Notion' },
      ctx,
    );
    expect(create).toHaveBeenCalledWith('org-1', { name: 'My New Flow' }, 'u-1');
    expect(result).toEqual({
      flowId: 'f-new',
      name: 'My New Flow',
      seedPrompt: 'Build a flow that syncs Slack messages to Notion',
    });
  });

  it('propagates errors from flows.create', async () => {
    const create = jest.fn().mockRejectedValue(new Error('Name too short'));
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { create } } });
    await expect(
      startFlowBuildTool.handler({ name: 'x', seedPrompt: 'some prompt' }, ctx),
    ).rejects.toThrow('Name too short');
  });
});
