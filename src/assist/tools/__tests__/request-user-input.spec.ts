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
    await requestUserInputTool.handler({ vendor: 'adp', fields: [{ name: 'clientId', label: 'Client ID', kind: 'secret', required: true }] }, ctx);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'form-prompt', form: expect.objectContaining({ vendor: 'adp' }) as Record<string, unknown> }));
  });

  it('emits form without vendor when not provided (backward compatible)', async () => {
    const emit = jest.fn();
    const ctx = buildCtx(emit);
    await requestUserInputTool.handler({ fields: [{ name: 'x', label: 'X', kind: 'text' }] }, ctx);
    const form = ((emit.mock.calls[0] as unknown[])[0] as { form: { vendor?: string } }).form;
    expect(form.vendor).toBeUndefined();
  });

  // SVC-TEST-150: FIELD_NAME_SCHEMA (SB-6) is the SOLE control against
  // JSONB-key/SQL injection via field names — the excluded characters
  // (' " \ ; ( )) matter because field names become JSONB object keys in a
  // parameterized SQL expression downstream. This charset had zero hostile-
  // name test coverage, so a loosened regex would ship 100% green.
  describe('FIELD_NAME_SCHEMA charset guard (SVC-TEST-150 / SB-6)', () => {
    function fieldsWithName(name: string) {
      return { title: 'x', fields: [{ name, label: 'L', kind: 'text' as const }] };
    }

    it.each([
      ["single quote — '", "client'id"],
      ['double quote — "', 'client"id'],
      ['backslash — \\', 'client\\id'],
      ['semicolon — ;', 'client;id'],
      ['open paren — (', 'client(id'],
      ['close paren — )', 'client)id'],
    ])('rejects a field name containing %s', async (_label, name) => {
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName(name))).rejects.toThrow();
    });

    it('rejects a field name over the 64-character limit', async () => {
      const tooLong = 'a'.repeat(65);
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName(tooLong))).rejects.toThrow();
    });

    it('accepts a field name at exactly the 64-character limit', async () => {
      const atLimit = 'a'.repeat(64);
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName(atLimit))).resolves.toBeDefined();
    });

    it('accepts a realistic legitimate LLM-generated field name ("API Secret")', async () => {
      const parsed = await requestUserInputTool.inputSchema.parseAsync(fieldsWithName('API Secret'));
      expect(parsed.fields[0].name).toBe('API Secret');
    });

    it('accepts underscore/hyphen field names ("client_id", "api-key")', async () => {
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName('client_id'))).resolves.toBeDefined();
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName('api-key'))).resolves.toBeDefined();
    });

    it('rejects an empty field name', async () => {
      await expect(requestUserInputTool.inputSchema.parseAsync(fieldsWithName(''))).rejects.toThrow();
    });
  });
});
