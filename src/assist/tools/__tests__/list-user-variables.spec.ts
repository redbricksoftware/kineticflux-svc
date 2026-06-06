import { listUserVariablesTool } from '../secrets/list-user-variables.tool.js';
import { AssistToolContext } from '../types.js';

function buildCtx(orgId: string, flowId: string, listFn: jest.Mock): AssistToolContext {
  return {
    organizationId: orgId,
    actorUserId: 'user-1',
    flowId,
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      componentAiMetadata: {},
      secretRefs: { listVariableNamesForFlow: listFn },
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('list_user_variables', () => {
  it('returns names only (no values)', async () => {
    const list = jest.fn().mockResolvedValue([{ variableName: 'KF_VAR_apiKey_abc', displayName: 'My Stripe key', kind: 'API_KEY' }]);
    const r = (await listUserVariablesTool.handler({}, buildCtx('org-1', 'flow-1', list))) as {
      variables: Array<{ variableName: string; displayName: string | null; kind: string | null }>;
    };
    expect(r.variables).toHaveLength(1);
    expect(r.variables[0].variableName).toBe('KF_VAR_apiKey_abc');
    expect(JSON.stringify(r)).not.toContain('value');
  });

  it('filters by both organizationId AND flowId (regression for langflow leak)', async () => {
    const list = jest.fn().mockResolvedValue([]);
    await listUserVariablesTool.handler({}, buildCtx('org-1', 'flow-1', list));
    expect(list).toHaveBeenCalledWith('org-1', 'flow-1');
  });

  it('mcpReadOnly is true (catalog/read surface)', () => {
    expect(listUserVariablesTool.mcpReadOnly).toBe(true);
  });
});
