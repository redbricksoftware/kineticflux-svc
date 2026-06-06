/**
 * E2E-style spec: Assist suggest_pro_service_quote tool runtime behaviour.
 *
 * Full LLM round-trip e2e is not viable without standing up the complete
 * NestJS app + DB — the AssistService's buildClient method requires a live
 * Anthropic key and the SSE streaming path is not easily stubs in an e2e
 * harness. Instead this spec exercises:
 *   1. The tool is registered in ASSIST_TOOLS.
 *   2. The handler executes and returns the expected shape.
 *   3. No DB writes occur (the handler is a read-only pass-through).
 *
 * The full Anthropic round-trip is exercised in integration at deploy time
 * with a real API key via the smoke-test playbook.
 */
import { ASSIST_TOOLS } from '../src/assist/tools/registry.js';
import { suggestProServiceQuoteTool } from '../src/assist/tools/pro-service-quote/suggest-pro-service-quote.tool.js';
import { AssistToolContext } from '../src/assist/tools/types.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

function buildCtx(overrides?: Partial<AssistToolContext>): AssistToolContext {
  return {
    organizationId: 'org-e2e-1',
    actorUserId: 'user-e2e-1',
    flowId: 'flow-e2e-1',
    conversationId: 'conv-e2e-1',
    messageId: 'msg-e2e-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: undefined,
      connectorRegistry: undefined,
      runsEnqueue: undefined as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: undefined as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: undefined as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: undefined as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: undefined as unknown as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  };
}

describe('Assist suggest_pro_service_quote — runtime e2e (handler-direct)', () => {
  it('tool is registered in ASSIST_TOOLS registry', () => {
    const found = ASSIST_TOOLS.find((t) => t.name === AssistToolNameENUM.SUGGEST_PRO_SERVICE_QUOTE);
    expect(found).toBeDefined();
    expect(found).toBe(suggestProServiceQuoteTool);
  });

  it('handler returns { shown: true, reason } matching input', async () => {
    const ctx = buildCtx();
    const result = await suggestProServiceQuoteTool.handler({ reason: 'Stuck on auth' }, ctx);
    expect(result).toEqual({ shown: true, reason: 'Stuck on auth' });
  });

  it('handler returns shown: true for a long but valid reason', async () => {
    const ctx = buildCtx();
    const reason = 'x'.repeat(240);
    const result = await suggestProServiceQuoteTool.handler({ reason }, ctx);
    expect(result).toEqual({ shown: true, reason });
  });

  it('handler does NOT emit any SSE events (read-only tool — no DB writes)', async () => {
    const emit: jest.Mock = jest.fn();
    const ctx = buildCtx({ emit });
    await suggestProServiceQuoteTool.handler({ reason: 'Stuck on auth' }, ctx);
    expect(emit).not.toHaveBeenCalled();
  });

  it('tool definition shape is correct', () => {
    expect(suggestProServiceQuoteTool.name).toBe('suggest_pro_service_quote');
    expect(typeof suggestProServiceQuoteTool.description).toBe('string');
    expect(suggestProServiceQuoteTool.description.length).toBeGreaterThan(0);
    expect(suggestProServiceQuoteTool.surface).toBe('flow');
    expect(suggestProServiceQuoteTool.mcpReadOnly).toBe(false);
  });

  it('inputSchema rejects reason > 240 chars', () => {
    const result = suggestProServiceQuoteTool.inputSchema.safeParse({ reason: 'x'.repeat(241) });
    expect(result.success).toBe(false);
  });

  it('outputSchema accepts { shown: true, reason }', () => {
    const result = suggestProServiceQuoteTool.outputSchema!.safeParse({ shown: true, reason: 'Stuck on auth' });
    expect(result.success).toBe(true);
  });
});
