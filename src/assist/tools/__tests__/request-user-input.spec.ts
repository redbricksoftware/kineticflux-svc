import { requestUserInputTool } from '../inline-form/request-user-input.tool.js';
import { isDeferredResult, AssistToolContext } from '../types.js';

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

  it('accepts a connectorInstance field-kind with vendor (via Zod schema)', async () => {
    const parsed = await requestUserInputTool.inputSchema.parseAsync({
      title: 'Pick an S3 connection',
      fields: [
        {
          name: 'connectionId',
          label: 'S3 connection',
          kind: 'connectorInstance',
          vendor: 's3',
          required: true,
        },
      ],
    });
    expect(parsed.fields[0]).toMatchObject({ kind: 'connectorInstance', vendor: 's3' });
  });

  it('rejects a connectorInstance field-kind that omits vendor', async () => {
    const emit = jest.fn();
    await expect(
      requestUserInputTool.inputSchema.parseAsync({
        title: 'Pick',
        fields: [{ name: 'cId', label: 'Conn', kind: 'connectorInstance', required: true } as unknown as Record<string, unknown>],
      }),
    ).rejects.toThrow();
    expect(emit).not.toHaveBeenCalled();
  });

  it('threads the optional vendor slug into the emitted form-prompt', async () => {
    const emit = jest.fn();
    const ctx = buildCtx(emit);
    await requestUserInputTool.handler(
      { vendor: 'adp', fields: [{ name: 'clientId', label: 'Client ID', kind: 'secret', required: true }] },
      ctx,
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'form-prompt', form: expect.objectContaining({ vendor: 'adp' }) }),
    );
  });

  it('emits form without vendor when not provided (backward compatible)', async () => {
    const emit = jest.fn();
    const ctx = buildCtx(emit);
    await requestUserInputTool.handler(
      { fields: [{ name: 'x', label: 'X', kind: 'text' }] },
      ctx,
    );
    const form = (emit.mock.calls[0][0] as { form: { vendor?: string } }).form;
    expect(form.vendor).toBeUndefined();
  });
});
