import { requestUserInputTool } from '../inline-form/request-user-input.tool';
import { isDeferredResult, AssistToolContext } from '../types';

function buildCtx(emit: jest.Mock): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit,
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
    },
  };
}

describe('request_user_input', () => {
  it('emits form-prompt and returns AssistToolDeferredResult', async () => {
    const emit = jest.fn();
    const r = await requestUserInputTool.handler(
      {
        title: 'API credentials',
        fields: [
          { name: 'clientId', label: 'Client ID', kind: 'text', required: true },
          { name: 'apiSecret', label: 'API Secret', kind: 'secret', required: true },
        ],
      },
      buildCtx(emit),
    );
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'form-prompt' }));
    expect(isDeferredResult(r)).toBe(true);
    if (isDeferredResult(r)) expect(r.callId).toBeTruthy();
  });

  it('mcpReadOnly is false (mutation surface)', () => {
    expect(requestUserInputTool.mcpReadOnly).toBe(false);
  });
});
