import { suggestProServiceQuoteTool } from '../pro-service-quote/suggest-pro-service-quote.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(): { ctx: AssistToolContext; emit: jest.Mock } {
  const emit = jest.fn();
  const ctx: AssistToolContext = {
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
  return { ctx, emit };
}

describe('suggest_pro_service_quote', () => {
  it('returns { shown: true, reason } matching the input reason', async () => {
    const { ctx } = buildCtx();
    const result = await suggestProServiceQuoteTool.handler({ reason: "I'm stuck on this mapping" }, ctx);
    expect(result).toEqual({ shown: true, reason: "I'm stuck on this mapping" });
  });

  it('does not emit any SSE events (read-only handler)', async () => {
    const { ctx, emit } = buildCtx();
    await suggestProServiceQuoteTool.handler({ reason: 'test' }, ctx);
    expect(emit).not.toHaveBeenCalled();
  });

  it('tool name matches enum value', () => {
    expect(suggestProServiceQuoteTool.name).toBe(AssistToolNameENUM.SUGGEST_PRO_SERVICE_QUOTE);
    expect(suggestProServiceQuoteTool.name).toBe('suggest_pro_service_quote');
  });

  it('mcpReadOnly is false', () => {
    expect(suggestProServiceQuoteTool.mcpReadOnly).toBe(false);
  });

  it('rejects reason exceeding 240 characters', () => {
    const parse = suggestProServiceQuoteTool.inputSchema.safeParse({ reason: 'x'.repeat(241) });
    expect(parse.success).toBe(false);
  });

  it('accepts reason at exactly 240 characters', () => {
    const parse = suggestProServiceQuoteTool.inputSchema.safeParse({ reason: 'x'.repeat(240) });
    expect(parse.success).toBe(true);
  });
});
