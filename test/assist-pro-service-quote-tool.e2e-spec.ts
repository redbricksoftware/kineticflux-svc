/**
 * Unit spec: Assist suggest_pro_service_quote tool handler behaviour.
 *
 * This file is intentionally NOT an e2e test: no NestJS app or DB is booted,
 * and the tool handler is called directly with a hand-built AssistToolContext.
 * It provides coverage of:
 *   1. Tool registration in ASSIST_TOOLS.
 *   2. Handler return shape.
 *   3. No DB writes occur (the handler is a read-only pass-through).
 *
 * HTTP/RBAC/org-scoping coverage for this tool must come from a full SSE-driven
 * e2e test using the FakeAnthropic + AppModule harness (not yet written; tracked
 * as a follow-up in the remediation plan).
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

describe('Assist suggest_pro_service_quote — handler unit tests', () => {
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
    expect(suggestProServiceQuoteTool.surfaces).toContain('flow');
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
