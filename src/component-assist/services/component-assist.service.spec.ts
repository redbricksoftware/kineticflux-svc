import { jest as jestEsm } from '@jest/globals';
import { ForbiddenException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AssistStreamService } from '../../assist/services/assist-stream.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import type { BudgetGate } from '../../budget/services/budgetGate.service.js';

// ── ESM mock: assertPublicUrlAsync from shared-dto/network ───────────────────
// buildClient awaits this guard before constructing the Anthropic client so an
// admin-supplied Ollama baseUrl can't point the SDK at an internal host
// (SSRF, ASMISC-1). Default: resolves (public host). Tests override per-case.
const assertPublicUrlAsyncMock = jestEsm.fn<(url: string, field: string) => Promise<void>>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: assertPublicUrlAsyncMock,
  assertPublicUrlSync: jest.fn().mockReturnValue(undefined),
  // fetchPinned (via shared/network/fetchPinned.ts) imports isBlockedIp +
  // normalizeNumericHost; include them so the ESM mock doesn't reject.
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
}));

// SUT imported dynamically after the mock so it picks up the intercepted guard.
const { ComponentAssistService } = await import('./component-assist.service.js');

/**
 * Unit-level coverage for the popover dispatch loop. The Anthropic SDK boundary
 * is mocked with an async iterable that yields `content_block_start` events
 * shaped like the real SDK — same seam the flow-level Assist tests use.
 *
 * Three scenarios:
 *  1. Happy path — patch keys all match the manifest, one attempt.
 *  2. Validation retry — first attempt has unknown fields, second attempt also
 *     fails. Dispatch loop ends with an `error` event after exactly 2 calls.
 *  3. Disabled — `assistEnabled: false` short-circuits before any LLM call.
 */
function asyncIter<T>(items: T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        next: (): Promise<IteratorResult<T>> => Promise.resolve(i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true }),
      };
    },
  };
}

describe('ComponentAssistService', () => {
  // FlowGraph uses `nodes`/`edges` (T20 fix). Each node has `data.componentId`.
  const baseFlow = {
    id: 'flow-1',
    data: {
      nodes: [
        {
          id: 'v-1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: 'http.request', config: {} },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    basedOnTemplateId: null,
  };

  const flows = { getById: jest.fn().mockResolvedValue(baseFlow) };
  const enabledManifest = {
    componentId: 'http.request',
    displayName: 'HTTP',
    inputs: [{ name: 'url', type: 'string' }],
    outputs: [],
    assistEnabled: true,
  };
  const componentsEnabled = { listManifests: () => [enabledManifest] };
  const ai = {
    resolveForComponent: jest.fn().mockResolvedValue({
      aiSummary: null,
      aiSystemPromptNotes: null,
    }),
  };
  const okConfig = {
    resolveForOrg: jest.fn().mockResolvedValue({
      status: 'OK',
      provider: 'ANTHROPIC',
      modelId: 'claude-opus-4-7',
      apiKey: 'sk-test',
      // XC-dos-limits-F1: source field required by the budget-gate check.
      // Default to 'org' so tests exercise the budget gate path.
      source: 'org',
    }),
  } as unknown as AssistConfigService;

  // XC-dos-limits-F1: default budget gate mock that passes (assertCanProceed resolves).
  const passingBudget = {
    assertCanProceed: jest.fn().mockResolvedValue(undefined),
  } as unknown as BudgetGate;

  function fakeSink() {
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    return {
      events,
      emit: (e: { type: string; [k: string]: unknown }) => events.push(e),
      close: jest.fn(),
    };
  }

  beforeEach(() => {
    flows.getById.mockClear();
    ai.resolveForComponent.mockClear();
    assertPublicUrlAsyncMock.mockReset();
    assertPublicUrlAsyncMock.mockResolvedValue(undefined);
  });

  it('emits a valid proposal on first attempt when patch fields match manifest', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget);

    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: {
                type: 'tool_use',
                id: 'tu-1',
                name: 'propose_config_update',
                input: { patch: { url: 'https://x.com' }, rationale: 'docs example' },
              },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(anth.messages.stream).toHaveBeenCalledTimes(1);
    expect(sink.events.find((e) => e.type === 'tool-call')).toBeTruthy();
    const toolResult = sink.events.find((e) => e.type === 'tool-result') as { result: { patch: Record<string, unknown>; rationale: string } } | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult!.result.patch).toEqual({ url: 'https://x.com' });
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('accumulates input_json_delta chunks (real SDK streaming shape)', async () => {
    // Production Anthropic SDK emits content_block_start with input: {} and
    // streams the actual tool args as input_json_delta chunks on
    // content_block_delta. The dispatcher must accumulate and parse those
    // chunks at content_block_stop.
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget);

    const fullJson = JSON.stringify({ patch: { url: 'https://example.com' }, rationale: 'docs' });
    const half = Math.floor(fullJson.length / 2);
    const part1 = fullJson.slice(0, half);
    const part2 = fullJson.slice(half);

    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: { type: 'tool_use', id: 'tu-real', name: 'propose_config_update', input: {} },
            },
            { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: part1 } },
            { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: part2 } },
            { type: 'content_block_stop' },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(anth.messages.stream).toHaveBeenCalledTimes(1);
    const toolResult = sink.events.find((e) => e.type === 'tool-result') as { result: { patch: Record<string, unknown>; rationale: string } } | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult!.result.patch).toEqual({ url: 'https://example.com' });
    expect(toolResult!.result.rationale).toBe('docs');
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('SVC-SEC-004: redacts secret-shaped values from the streamed proposal (patch + rationale)', async () => {
    // The proposal crosses the SSE boundary to the browser. A secret the model
    // echoed from the prompt/config (e.g. into a sensitive-key field or inline
    // in the rationale) must be scrubbed before emit, mirroring AssistService.
    const secretManifest = {
      componentId: 'http.request',
      displayName: 'HTTP',
      inputs: [{ name: 'api_key', type: 'string' }],
      outputs: [],
      assistEnabled: true,
    };
    const componentsSecret = { listManifests: () => [secretManifest] };
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsSecret, ai, okConfig, passingBudget);

    const SECRET_VALUE = 'sk_live_abcdefghijklmnopqrstuvwxyz0123456789';
    const INLINE_SECRET = 'AKIAIOSFODNN7EXAMPLE';
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: {
                type: 'tool_use',
                id: 'tu-1',
                name: 'propose_config_update',
                input: { patch: { api_key: SECRET_VALUE }, rationale: `set the key to ${INLINE_SECRET} as shown` },
              },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the api key', sink);

    const toolResult = sink.events.find((e) => e.type === 'tool-result') as { result: { patch: Record<string, unknown>; rationale: string } } | undefined;
    expect(toolResult).toBeDefined();
    // Neither the whole-value secret nor the inline token survive to the wire.
    expect(JSON.stringify(toolResult!.result)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(toolResult!.result)).not.toContain(INLINE_SECRET);
    expect(toolResult!.result.patch.api_key).toBe(SECRET_REDACTION_SENTINEL);
    expect(toolResult!.result.rationale).toContain(SECRET_REDACTION_SENTINEL);

    // The tool-call event carries the same redacted copy.
    const toolCall = sink.events.find((e) => e.type === 'tool-call') as { args: { patch: Record<string, unknown>; rationale: string } } | undefined;
    expect(toolCall).toBeDefined();
    expect(JSON.stringify(toolCall!.args)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(toolCall!.args)).not.toContain(INLINE_SECRET);
  });

  it('SVC-XUX-006: logs only rawLen (never raw content) when streamed tool input fails to parse', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget);
    // Tool-input parse-fail logging now lives in the AnthropicProvider adapter (its
    // own Logger instance), so spy on the Logger prototype to catch it end-to-end.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // Non-JSON accumulator that echoes a prompt-supplied credential inline.
    const secretishJunk = '{ not json AKIAIOSFODNN7EXAMPLE';
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: {} } },
            { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: secretishJunk } },
            { type: 'content_block_stop' },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());

    const parseWarn = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('input_json_delta parse failed'));
    expect(parseWarn).toBeDefined();
    expect(parseWarn).toContain(`rawLen=${secretishJunk.length}`);
    expect(parseWarn).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(parseWarn).not.toContain('not json');
    warnSpy.mockRestore();
  });

  it('retries once on invalid field name and surfaces error on second failure', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget);

    const anth = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIter([
              {
                type: 'content_block_start',
                content_block: {
                  type: 'tool_use',
                  id: 'tu-1',
                  name: 'propose_config_update',
                  input: { patch: { wrongField: 'x' }, rationale: 'r' },
                },
              },
            ]),
          )
          .mockReturnValueOnce(
            asyncIter([
              {
                type: 'content_block_start',
                content_block: {
                  type: 'tool_use',
                  id: 'tu-2',
                  name: 'propose_config_update',
                  input: { patch: { stillWrong: 'y' }, rationale: 'r' },
                },
              },
            ]),
          ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set something', sink);

    expect(anth.messages.stream).toHaveBeenCalledTimes(2);
    const errorEvent = sink.events.find((e) => e.type === 'error') as { code: string; message: string } | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.code).toBe('invalid_proposal');
    expect(errorEvent!.message).toContain('Invalid field names');
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();

    // svc-10-F3: the second turn must be a proper multi-turn conversation:
    // [user] → [assistant tool_use] → [user tool_result is_error]
    // so the model sees its own prior call and a structured error.
    const streamCalls = anth.messages.stream.mock.calls as Array<
      [
        {
          messages: Array<{
            role: string;
            content: string | Array<{ type: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean; content?: string }>;
          }>;
        },
      ]
    >;
    const secondCallArgs = streamCalls[1][0];
    expect(secondCallArgs.messages).toHaveLength(3);

    // Turn 0: original user prompt
    expect(secondCallArgs.messages[0].role).toBe('user');

    // Turn 1: prior assistant tool_use block
    const assistantTurn = secondCallArgs.messages[1];
    expect(assistantTurn.role).toBe('assistant');
    expect(Array.isArray(assistantTurn.content)).toBe(true);
    const toolUseBlock = (assistantTurn.content as Array<{ type: string; id: string; name: string }>)[0];
    expect(toolUseBlock.type).toBe('tool_use');
    expect(toolUseBlock.id).toBe('tu-1');
    expect(toolUseBlock.name).toBe('propose_config_update');

    // Turn 2: user tool_result with is_error
    const userToolResultTurn = secondCallArgs.messages[2];
    expect(userToolResultTurn.role).toBe('user');
    expect(Array.isArray(userToolResultTurn.content)).toBe(true);
    const toolResultBlock = (userToolResultTurn.content as Array<{ type: string; tool_use_id: string; is_error: boolean; content: string }>)[0];
    expect(toolResultBlock.type).toBe('tool_result');
    expect(toolResultBlock.tool_use_id).toBe('tu-1');
    expect(toolResultBlock.is_error).toBe(true);
    expect(toolResultBlock.content).toContain('Invalid field names');
  });

  it('surfaces error when LLM emits text only with no tool_use', async () => {
    // When the model returns text but no propose_config_update call, the
    // dispatch loop ends with proposedPatch = null and retries up to
    // MAX_VALIDATION_RETRIES times. After exhausting retries, an error event
    // is emitted (code: 'invalid_proposal').
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget);

    const anth = {
      messages: {
        // Both attempts return text only — no tool_use block.
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: 'Here is my suggestion...' },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'configure me', sink);

    // Both retries exhausted — should surface an error event.
    expect(anth.messages.stream).toHaveBeenCalledTimes(2);
    const errorEvent = sink.events.find((e) => e.type === 'error') as { code: string; message: string } | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.code).toBe('invalid_proposal');
    expect(errorEvent!.message).toContain('No proposal returned');
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('rejects vertex on a component with assistEnabled: false (404)', async () => {
    const disabledManifest = { ...enabledManifest, assistEnabled: false };
    const componentsDisabled = { listManifests: () => [disabledManifest] };
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsDisabled, ai, okConfig, passingBudget);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'x', sink)).rejects.toThrow(NotFoundException);
  });

  it('throws ForbiddenException when org has Assist DISABLED', async () => {
    const disabledConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'DISABLED' }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, disabledConfig, passingBudget);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).rejects.toThrow(ForbiddenException);
  });

  it('throws ServiceUnavailableException when no Assist key is configured', async () => {
    const unconfigured = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, unconfigured, passingBudget);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).rejects.toThrow(ServiceUnavailableException);
  });

  it('SSRF guard: validates an admin-supplied baseUrl before constructing the client', async () => {
    const ollamaConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'OLLAMA',
        modelId: 'llama3',
        apiKey: 'sk-test',
        baseUrl: 'http://ollama.example.com:11434',
        source: 'platform',
      }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, ollamaConfig, passingBudget);

    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'https://x.com' }, rationale: 'r' } },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(assertPublicUrlAsyncMock).toHaveBeenCalledWith('http://ollama.example.com:11434', 'baseUrl');
  });

  it('SSRF guard: rejects when baseUrl points at an internal host (guard throws, SDK never reached)', async () => {
    assertPublicUrlAsyncMock.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
    const metadataConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'OLLAMA',
        modelId: 'llama3',
        apiKey: 'sk-test',
        baseUrl: 'http://169.254.169.254/',
        source: 'platform',
      }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, metadataConfig, passingBudget);

    const anth = { messages: { stream: jest.fn() } };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).rejects.toThrow('host not allowed');
    // The guard threw before the LLM stream was ever invoked.
    expect(anth.messages.stream).not.toHaveBeenCalled();
  });

  // ── XC-dos-limits-F1: budget gate coverage ────────────────────────────────

  it('XC-dos-limits-F1: calls budgetGate.assertCanProceed for org-funded source before LLM call', async () => {
    const orgFundedConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'ANTHROPIC',
        modelId: 'claude-opus-4-7',
        apiKey: 'sk-test',
        source: 'org',
      }),
    } as unknown as AssistConfigService;
    const budgetMock = { assertCanProceed: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, orgFundedConfig, budgetMock);
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const assertCanProceedMock = budgetMock.assertCanProceed as jest.Mock;
    expect(assertCanProceedMock).toHaveBeenCalledWith('org-1');
  });

  it('XC-dos-limits-F1: calls budgetGate.assertCanProceed for platform-funded source', async () => {
    const platformFundedConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'ANTHROPIC',
        modelId: 'claude-opus-4-7',
        apiKey: 'sk-test',
        source: 'platform',
      }),
    } as unknown as AssistConfigService;
    const budgetMock2 = { assertCanProceed: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, platformFundedConfig, budgetMock2);
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const assertCanProceedPlatform = budgetMock2.assertCanProceed as jest.Mock;
    expect(assertCanProceedPlatform).toHaveBeenCalledWith('org-1');
  });

  it('XC-dos-limits-F1: skips budgetGate.assertCanProceed for user-funded (BYO-key) source', async () => {
    const userFundedConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({
        status: 'OK',
        provider: 'ANTHROPIC',
        modelId: 'claude-opus-4-7',
        apiKey: 'sk-byo',
        source: 'user',
      }),
    } as unknown as AssistConfigService;
    const budgetMock3 = { assertCanProceed: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, userFundedConfig, budgetMock3);
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());
    // User-funded: budget gate must NOT be consulted (T4 policy).
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const assertCanProceedUser = budgetMock3.assertCanProceed as jest.Mock;
    expect(assertCanProceedUser).not.toHaveBeenCalled();
  });

  it('XC-dos-limits-F1: propagates BudgetExceededException from assertCanProceed before LLM call', async () => {
    const { BudgetExceededException } = await import('../../budget/exceptions/budgetExceeded.exception.js');
    const { TokenBudgetBlockerENUM } = await import('@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum');
    const blockedBudget = {
      assertCanProceed: jest.fn().mockRejectedValue(
        new BudgetExceededException({
          code: 'BUDGET_EXCEEDED',
          blockedBy: TokenBudgetBlockerENUM.MONTH,
          remaining: { day: null, week: null, month: '0', year: null },
          cap: { day: null, week: null, month: '10000', year: null },
          currency: 'USD',
          message: 'Budget cap reached',
        }),
      ),
    } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, blockedBudget);
    const anth = { messages: { stream: jest.fn() } };
    svc.setAnthropicClientForTest(anth);
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink())).rejects.toBeInstanceOf(BudgetExceededException);
    // LLM stream must never be invoked when the org is over budget.
    expect(anth.messages.stream).not.toHaveBeenCalled();
  });
});
