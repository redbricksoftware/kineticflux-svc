import { jest as jestEsm } from '@jest/globals';
import { ForbiddenException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AssistStreamService } from '../../assist/services/assist-stream.service.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import type { AssistUsageRecorder } from '../../assist/services/assistUsageRecorder.service.js';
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
// AnthropicProvider wraps the fake Anthropic client for the setProviderForTest seam.
const { AnthropicProvider } = await import('../../assist/llm/anthropic.provider.js');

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

  // XC-dos-limits-F1: default budget gate mock that passes (both gates resolve).
  // `assertCreditsAvailable` is consulted for EVERY source, `assertCanProceed`
  // only for non-user sources — see the gate-coverage block below.
  const passingBudget = {
    assertCanProceed: jest.fn().mockResolvedValue(undefined),
    assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
  } as unknown as BudgetGate;

  // Every popover request meters its token spend on token-svc. Shared instance,
  // cleared per test; the metering block below reads its calls.
  const recordAssistUsage = jest.fn().mockResolvedValue('posted');
  const recorder = { recordAssistUsage } as unknown as AssistUsageRecorder;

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
    recordAssistUsage.mockClear();
    recordAssistUsage.mockResolvedValue('posted');
    assertPublicUrlAsyncMock.mockReset();
    assertPublicUrlAsyncMock.mockResolvedValue(undefined);
  });

  it('emits a valid proposal on first attempt when patch fields match manifest', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);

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
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);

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
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsSecret, ai, okConfig, passingBudget, recorder);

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
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    // Tool-input parse-fail logging now lives in the AnthropicProvider adapter (its
    // own Logger instance), so spy on the Logger prototype to catch it end-to-end.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    // Non-JSON accumulator that echoes a prompt-supplied credential inline.
    const secretishJunk = '{ not json AKIAIOSFODNN7EXAMPLE';
    const anth = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValue(
            asyncIter([
              { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: {} } },
              { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: secretishJunk } },
              { type: 'content_block_stop' },
            ]),
          ),
      },
    };
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);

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
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);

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
    svc.setProviderForTest(new AnthropicProvider(anth as never));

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
    const svc = new ComponentAssistService(stream, flows, componentsDisabled, ai, okConfig, passingBudget, recorder);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'x', sink)).rejects.toThrow(NotFoundException);
  });

  it('throws ForbiddenException when org has Assist DISABLED', async () => {
    const disabledConfig = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'DISABLED' }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, disabledConfig, passingBudget, recorder);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).rejects.toThrow(ForbiddenException);
  });

  it('throws ServiceUnavailableException when no Assist key is configured', async () => {
    const unconfigured = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, unconfigured, passingBudget, recorder);

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).rejects.toThrow(ServiceUnavailableException);
  });

  // SSRF guard for an admin-supplied baseUrl now lives in buildLlmProvider
  // (assertAssistBaseUrlAllowed — strict in cloud, dev carve-out for local Ollama),
  // shared by every Assist call site. Its coverage is the AssistService.buildProvider
  // describe block (which delegates to buildLlmProvider) + the ProviderFactory spec;
  // component-assist delegates client construction, so it no longer re-tests the gate.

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
    const budgetMock = { assertCanProceed: jest.fn().mockResolvedValue(undefined), assertCreditsAvailable: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, orgFundedConfig, budgetMock, recorder);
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
    svc.setProviderForTest(new AnthropicProvider(anth as never));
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
    const budgetMock2 = { assertCanProceed: jest.fn().mockResolvedValue(undefined), assertCreditsAvailable: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, platformFundedConfig, budgetMock2, recorder);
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
    svc.setProviderForTest(new AnthropicProvider(anth as never));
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
    const budgetMock3 = { assertCanProceed: jest.fn().mockResolvedValue(undefined), assertCreditsAvailable: jest.fn().mockResolvedValue(undefined) } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, userFundedConfig, budgetMock3, recorder);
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
    svc.setProviderForTest(new AnthropicProvider(anth as never));
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());
    // User-funded: the CENTS gate must NOT be consulted (unchanged policy — a
    // user's own key never spends against the org's USD cap). The CREDIT gate
    // still is; that arm is asserted in the credit block below.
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
      assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
    } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, blockedBudget, recorder);
    const anth = { messages: { stream: jest.fn() } };
    svc.setProviderForTest(new AnthropicProvider(anth as never));
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink())).rejects.toBeInstanceOf(BudgetExceededException);
    // LLM stream must never be invoked when the org is over budget.
    expect(anth.messages.stream).not.toHaveBeenCalled();
  });

  // ── BYO credit-check posture (bryced ruling 2026-08-02) ───────────────────
  //
  // The popover burns real provider tokens whoever's key pays for them, so the
  // CREDIT gate is consulted for every source — a credit-less org must not be
  // able to drive assistant activity simply by supplying its own key. It is a
  // read-only check, never a hold: holds exist to be settled against a charge,
  // and this path takes none. Reference posture:
  // DiagnosisEligibilityService.reserveCreditsFor.

  /** Config resolving to `source`, and a budget gate whose credit arm behaves as given. */
  function creditGateSetup(source: 'user' | 'org' | 'platform', creditArm: jest.Mock) {
    const config = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-4-7', apiKey: 'sk-test', source }),
    } as unknown as AssistConfigService;
    const budget = { assertCanProceed: jest.fn().mockResolvedValue(undefined), assertCreditsAvailable: creditArm } as unknown as BudgetGate;
    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([{ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } } }]),
        ),
      },
    };
    const svc = new ComponentAssistService(new AssistStreamService(), flows, componentsEnabled, ai, config, budget, recorder);
    svc.setProviderForTest(new AnthropicProvider(anth as never));
    return { svc, anth };
  }

  it.each(['user', 'org', 'platform'] as const)('checks credits for source:%s — every funding arm is credit-gated', async (source) => {
    const assertCreditsAvailable = jest.fn().mockResolvedValue(undefined);
    const { svc } = creditGateSetup(source, assertCreditsAvailable);
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());
    expect(assertCreditsAvailable).toHaveBeenCalledWith('org-1');
  });

  it.each(['user', 'org'] as const)('source:%s (BYO) with exhausted credits is REFUSED before any provider call', async (source) => {
    const { BudgetExceededException } = await import('../../budget/exceptions/budgetExceeded.exception.js');
    const { TokenBudgetBlockerENUM } = await import('@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum');
    const assertCreditsAvailable = jest.fn().mockRejectedValue(
      new BudgetExceededException({
        code: 'BUDGET_EXCEEDED',
        blockedBy: TokenBudgetBlockerENUM.CREDITS,
        remaining: { day: null, week: null, month: null, year: '0' },
        cap: { day: null, week: null, month: null, year: '0' },
        currency: 'CREDITS',
        message: 'Out of credits',
      }),
    );
    const { svc, anth } = creditGateSetup(source, assertCreditsAvailable);

    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink())).rejects.toBeInstanceOf(BudgetExceededException);
    expect(anth.messages.stream).not.toHaveBeenCalled();
    expect(recordAssistUsage).not.toHaveBeenCalled();
  });

  // The check must stay READ-ONLY on every arm: a popover request settles no
  // hold, so taking one would strand it until its TTL and double-count the
  // spend. Asserting "credits were checked" alone would not catch a reserve
  // creeping in here.
  it.each(['user', 'org', 'platform'] as const)('source:%s takes NO reservation — the credit gate is read-only here', async (source) => {
    const assertCreditsAvailable = jest.fn().mockResolvedValue(undefined);
    const config = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-4-7', apiKey: 'sk-test', source }),
    } as unknown as AssistConfigService;
    const reserve = jest.fn();
    const reserveCreditsForPlatformCost = jest.fn();
    const budget = { assertCanProceed: jest.fn().mockResolvedValue(undefined), assertCreditsAvailable, reserve, reserveCreditsForPlatformCost } as unknown as BudgetGate;
    const svc = new ComponentAssistService(new AssistStreamService(), flows, componentsEnabled, ai, config, budget, recorder);
    svc.setProviderForTest(
      new AnthropicProvider({
        messages: {
          stream: jest.fn().mockReturnValue(
            asyncIter([{ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } } }]),
          ),
        },
      } as never),
    );

    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());

    expect(assertCreditsAvailable).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
    expect(reserveCreditsForPlatformCost).not.toHaveBeenCalled();
  });

  // ── usage metering (site D) ───────────────────────────────────────────────
  //
  // The popover was the one Assist surface whose spend was completely invisible
  // to token-svc: its usage events were discarded alongside the text deltas.

  /** A tool_use proposal plus the message_start/message_delta pair usage rides on. */
  function proposalWithUsage(patch: Record<string, unknown>, u: { input: number; output: number; cacheWrite?: number; cacheRead?: number }) {
    return asyncIter([
      { type: 'message_start', message: { usage: { input_tokens: u.input, cache_creation_input_tokens: u.cacheWrite ?? 0, cache_read_input_tokens: u.cacheRead ?? 0 } } },
      { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch, rationale: 'r' } } },
      { type: 'message_delta', usage: { output_tokens: u.output } },
    ]);
  }

  function firstUsageCall(): Record<string, unknown> {
    return (recordAssistUsage.mock.calls as unknown as unknown[][])[0][0] as Record<string, unknown>;
  }

  it('meters a successful proposal under the request message id', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(new AnthropicProvider({ messages: { stream: jest.fn().mockReturnValue(proposalWithUsage({ url: 'https://x.com' }, { input: 300, output: 40, cacheWrite: 5, cacheRead: 90 })) } } as never));

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    const posted = firstUsageCall();
    expect(posted).toMatchObject({
      organizationId: 'org-1',
      eventName: 'component_assist',
      source: 'org',
      modelId: 'claude-opus-4-7',
      usage: { inputTokens: 300, outputTokens: 40, cacheCreationTokens: 5, cacheReadTokens: 90 },
      metadata: { flowId: 'flow-1', vertexId: 'v-1', componentId: 'http.request' },
    });
    // The key is the request's message id — the same one the SSE events carry.
    const doneEvent = sink.events.find((e) => e.type === 'done');
    expect(posted['idempotencyKey']).toBe(doneEvent?.['messageId']);
  });

  // A validation retry is a second REAL provider call. Both attempts' tokens
  // belong to the one request, so they must be summed under one key rather than
  // posted twice (which the shared key would dedupe into an under-charge) or
  // counted once (which would drop the first attempt's burn).
  it('sums both attempts of a validation retry into ONE event', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(
      new AnthropicProvider({
        messages: {
          stream: jest
            .fn()
            .mockReturnValueOnce(proposalWithUsage({ not_a_field: 1 }, { input: 100, output: 10 }))
            .mockReturnValueOnce(proposalWithUsage({ url: 'https://x.com' }, { input: 250, output: 25 })),
        },
      } as never),
    );

    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());

    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstUsageCall()).toMatchObject({ usage: { inputTokens: 350, outputTokens: 35 } });
  });

  it('meters a request that exhausted its attempts — the tokens burned either way', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(new AnthropicProvider({ messages: { stream: jest.fn().mockReturnValue(proposalWithUsage({ nope: 1 }, { input: 60, output: 6 })) } } as never));

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(sink.events.find((e) => e.type === 'error')).toBeTruthy();
    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstUsageCall()).toMatchObject({ usage: { inputTokens: 120, outputTokens: 12 } });
  });

  it('threads the funding source through so a BYO popover is recorded and waived', async () => {
    const userFunded = {
      resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-4-7', apiKey: 'sk-byo', source: 'user' }),
    } as unknown as AssistConfigService;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, userFunded, passingBudget, recorder);
    svc.setProviderForTest(new AnthropicProvider({ messages: { stream: jest.fn().mockReturnValue(proposalWithUsage({ url: 'https://x.com' }, { input: 10, output: 1 })) } } as never));

    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink());

    expect(firstUsageCall()).toMatchObject({ source: 'user' });
  });

  // Unlike the panel turn, a popover request's idempotency key is fixed before
  // the first attempt, so a mid-stream failure has somewhere to bill to.
  it('meters what burned before a provider throw, and lets the error through', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(
      new AnthropicProvider({
        messages: {
          stream: jest
            .fn()
            .mockReturnValueOnce(proposalWithUsage({ not_a_field: 1 }, { input: 100, output: 10 }))
            .mockImplementationOnce(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('anthropic 529')) }) })),
        },
      } as never),
    );

    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink())).rejects.toThrow('anthropic 529');
    expect(recordAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstUsageCall()).toMatchObject({ usage: { inputTokens: 100, outputTokens: 10 } });
  });

  it('posts nothing when the provider reported no usage at all', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(
      new AnthropicProvider({
        messages: {
          stream: jest.fn().mockReturnValue(asyncIter([{ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'propose_config_update', input: { patch: { url: 'x' }, rationale: 'r' } } }])),
        },
      } as never),
    );

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink);

    expect(sink.events.find((e) => e.type === 'tool-result')).toBeTruthy();
    expect(recordAssistUsage).not.toHaveBeenCalled();
  });

  // The meter runs in the request's `finally`, so a throw out of it would
  // REPLACE the proposal the user is waiting on with a billing error.
  it('a metering failure never breaks the proposal', async () => {
    recordAssistUsage.mockRejectedValueOnce(new Error('token-svc exploded'));
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, passingBudget, recorder);
    svc.setProviderForTest(new AnthropicProvider({ messages: { stream: jest.fn().mockReturnValue(proposalWithUsage({ url: 'https://x.com' }, { input: 10, output: 1 })) } } as never));

    const sink = fakeSink();
    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink)).resolves.toBeUndefined();
    expect(sink.events.find((e) => e.type === 'tool-result')).toBeTruthy();
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('does not meter a request blocked at the budget gate — it never reached a provider', async () => {
    const { BudgetExceededException } = await import('../../budget/exceptions/budgetExceeded.exception.js');
    const { TokenBudgetBlockerENUM } = await import('@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum');
    const blocked = {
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
      assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
    } as unknown as BudgetGate;
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(stream, flows, componentsEnabled, ai, okConfig, blocked, recorder);
    svc.setProviderForTest(new AnthropicProvider({ messages: { stream: jest.fn() } } as never));

    await expect(svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', fakeSink())).rejects.toBeInstanceOf(BudgetExceededException);
    expect(recordAssistUsage).not.toHaveBeenCalled();
  });
});
