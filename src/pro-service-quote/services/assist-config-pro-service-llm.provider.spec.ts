/**
 * SVC-ARCH-023: the pro-service quote draft was the last svc call site that
 * spent tokens on an org's resolved Assist config and posted nothing to
 * token-svc. These pin the metering contract it now honours.
 */
import { recorderWithSlowTokenSvc } from '../../../test/helpers/usageOutboxKit.js';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import type { AssistUsageRecorder } from '../../assist/usage/assistUsageRecorder.service.js';
import { LlmResponseError, type LlmProvider, type LlmUsage } from '../../assist/llm/types.js';
import { AssistConfigProServiceLLMProvider } from './assist-config-pro-service-llm.provider.js';
import type { QuoteTextInput } from './pro-service-llm-provider.interface.js';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const FLOW_ID = '00000000-0000-4000-8000-000000000002';

const GOOD_JSON = JSON.stringify({
  headlineSummary: 'A quote.',
  narrative: 'Para one.\n\nPara two.\n\nPara three.',
  conversationSummary: null,
});

function usage(over: Partial<LlmUsage> = {}): LlmUsage {
  return { inputTokens: 900, outputTokens: 120, cacheReadTokens: 64, cacheCreationTokens: 32, reasoningTokens: 0, ...over };
}

function input(over: Partial<QuoteTextInput> = {}): QuoteTextInput {
  return {
    flowName: 'Nightly sync',
    componentBreakdown: [{ type: 'HttpRequest', minutesLow: 10, minutesHigh: 20 }],
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    ...over,
  };
}

/**
 * Subclass rather than a cast: `buildProvider` is protected, and overriding it
 * here is what keeps the spec hermetic — the real factory resolves and pins the
 * target host, so touching it would need live DNS.
 */
class TestProvider extends AssistConfigProServiceLLMProvider {
  setLlm(llm: LlmProvider | Error): void {
    this.buildProvider = (): Promise<LlmProvider> => (llm instanceof Error ? Promise.reject(llm) : Promise.resolve(llm));
  }
}

describe('AssistConfigProServiceLLMProvider — token-svc metering (SVC-ARCH-023)', () => {
  let keepAssistUsage: jest.Mock;
  let recorder: AssistUsageRecorder;
  let resolveForOrg: jest.Mock;
  let assistConfig: AssistConfigService;
  let complete: jest.Mock;
  let svc: TestProvider;

  function resolvedOk(source: 'user' | 'org' | 'platform'): void {
    resolveForOrg.mockResolvedValue({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6', apiKey: 'sk-test', baseUrl: null, source });
  }

  function firstPost(): Record<string, unknown> {
    return (keepAssistUsage.mock.calls as unknown[][])[0][0] as Record<string, unknown>;
  }

  beforeEach(() => {
    keepAssistUsage = jest.fn().mockResolvedValue('posted');
    recorder = { keepAssistUsage } as unknown as AssistUsageRecorder;
    resolveForOrg = jest.fn();
    assistConfig = { resolveForOrg } as unknown as AssistConfigService;
    complete = jest.fn().mockResolvedValue({ text: GOOD_JSON, usage: usage(), stopReason: 'complete', toolCalls: [] });
    svc = new TestProvider(assistConfig, recorder);
    svc.setLlm({ complete, streamTurn: jest.fn() });
    jest.spyOn(svc['logger'], 'warn').mockImplementation(() => undefined);
  });

  it('meters an org-BYO draft as BYO, keyed once per request, with all four counters', async () => {
    resolvedOk('org');

    const out = await svc.generateQuoteText(input());

    expect(out.headlineSummary).toBe('A quote.');
    expect(keepAssistUsage).toHaveBeenCalledTimes(1);
    expect(firstPost()).toMatchObject({
      organizationId: ORG_ID,
      eventName: 'pro_service_quote',
      source: 'org',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-5-6',
      usage: { inputTokens: 900, outputTokens: 120, cacheCreationTokens: 32, cacheReadTokens: 64 },
      metadata: { flowId: FLOW_ID },
    });
    // The whole point of the finding: the funding source reaches the recorder.
    // A key that is absent/undefined would silently bill as BYO.
    // Derived by the shared Assist key module, never hand-rolled here.
    expect(firstPost().idempotencyKey).toMatch(/^pro-service-quote:/);
  });

  it('meters a platform-funded draft with source=platform — the spend the finding said left no trace', async () => {
    resolvedOk('platform');

    await svc.generateQuoteText(input());

    expect(firstPost()).toMatchObject({ source: 'platform', eventName: 'pro_service_quote' });
  });

  /**
   * ASSIST-PLATFORM-COST-CENTER (ruling #19). Before this, the site sent
   * `providerSource: PLATFORM`, which token-svc implements as "record the cost
   * AND consume the org's flux credits at the peg". A customer would have paid
   * credits to receive a sales quote from us — and at zero balance we would have
   * failed them precisely when they were trying to give us money.
   */
  it('never charges the customer for a platform-funded quote — it books to the cost center', async () => {
    resolvedOk('platform');

    await svc.generateQuoteText(input());

    expect(firstPost().platformBilling).toBe('COST_CENTER');
  });

  it('a BYO draft still bills as BYO — platformBilling is inert when the org key paid', async () => {
    resolvedOk('org');

    await svc.generateQuoteText(input());

    // Both are passed; only `source` decides here. An org that paid its own
    // provider is already free, so nothing to absorb and nothing to charge back.
    expect(firstPost()).toMatchObject({ source: 'org', platformBilling: 'COST_CENTER' });
  });

  it('still meters when the reply is unparseable — the tokens burned either way', async () => {
    resolvedOk('platform');
    complete.mockResolvedValue({ text: 'not json at all', usage: usage(), stopReason: 'complete', toolCalls: [] });

    const out = await svc.generateQuoteText(input());

    expect(out.narrative).toContain('placeholder');
    expect(keepAssistUsage).toHaveBeenCalledTimes(1);
  });

  it.each(['max_tokens', 'refusal'])('returns the placeholder, and still meters, when the reply ended with %s', async (stopReason) => {
    resolvedOk('platform');
    complete.mockResolvedValue({ text: GOOD_JSON, usage: usage(), stopReason, toolCalls: [] });

    const out = await svc.generateQuoteText(input());

    expect(out.narrative).toContain('placeholder');
    expect(keepAssistUsage).toHaveBeenCalledTimes(1);
  });

  it('asks for low effort and leaves room for reasoning beside the draft', async () => {
    resolvedOk('platform');
    await svc.generateQuoteText(input());
    expect((complete.mock.calls as unknown[][])[0][0]).toMatchObject({ effort: 'low', maxOutputTokens: 8192 });
  });

  it('meters a response it could not use', async () => {
    resolvedOk('platform');
    complete.mockRejectedValue(new LlmResponseError('no stop reason', usage()));

    expect((await svc.generateQuoteText(input())).narrative).toContain('placeholder');
    expect(keepAssistUsage).toHaveBeenCalledTimes(1);
  });

  it('does NOT meter when the provider throws — nothing was spent', async () => {
    resolvedOk('platform');
    complete.mockRejectedValue(new Error('provider exploded'));

    const out = await svc.generateQuoteText(input());

    expect(out).toMatchObject({ headlineSummary: 'Pro-service estimate (preview).' });
    expect(keepAssistUsage).not.toHaveBeenCalled();
  });

  it('does NOT meter a zero-token reply — a zero-token event is ledger noise', async () => {
    resolvedOk('org');
    complete.mockResolvedValue({ text: GOOD_JSON, usage: usage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }), stopReason: 'complete', toolCalls: [] });

    await svc.generateQuoteText(input());

    expect(keepAssistUsage).not.toHaveBeenCalled();
  });

  it('does NOT meter when config resolution never yields a key', async () => {
    resolveForOrg.mockResolvedValue({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' });

    await svc.generateQuoteText(input());

    expect(complete).not.toHaveBeenCalled();
    expect(keepAssistUsage).not.toHaveBeenCalled();
  });

  it('keeps what token-svc does not take, without a word of the quote, and does not wait for the post (D105)', async () => {
    resolvedOk('platform');
    const { recorder: slow, kept, refuse } = recorderWithSlowTokenSvc();
    svc = new TestProvider(assistConfig, slow);
    svc.setLlm({ complete, streamTurn: jest.fn() });
    await expect(svc.generateQuoteText(input())).resolves.toMatchObject({ headlineSummary: 'A quote.' });
    expect(kept).toEqual([
      {
        orgId: ORG_ID,
        name: 'pro_service_quote',
        occurredAt: expect.any(String) as string,
        llm: 'anthropic',
        model: 'claude-sonnet-5-6',
        inputTokens: '900',
        outputTokens: '120',
        cacheWriteTokens: '32',
        cacheReadTokens: '64',
        idempotencyKey: expect.stringMatching(/^pro-service-quote:/) as string,
        payer: { source: 'PLATFORM_COST_CENTER' },
        metadata: { flowId: FLOW_ID, assistPlatformKey: true },
      },
    ]);
    refuse();
  });

  it('returns the quote even when metering rejects — billing must never break a preview', async () => {
    resolvedOk('platform');
    keepAssistUsage.mockRejectedValue(new Error('token-svc exploded'));

    await expect(svc.generateQuoteText(input())).resolves.toMatchObject({ headlineSummary: 'A quote.' });
  });

  it('omits flowId metadata when the caller did not supply one', async () => {
    resolvedOk('org');

    await svc.generateQuoteText(input({ flowId: undefined }));

    expect(firstPost().metadata).toEqual({});
  });

  describe('how long and how often it drafts', () => {
    const hangs = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));

    it.each(['the configuration', 'the model'])(
      'gives the canned text before the browser gives up after 20 s, when %s hangs (svc-089-02)',
      async (what) => {
        resolvedOk('platform');
        if (what === 'the model') complete.mockImplementation((_req: unknown, signal: AbortSignal) => hangs(signal));
        else resolveForOrg.mockReturnValue(new Promise(() => undefined));
        const since = Date.now();
        expect((await svc.generateQuoteText(input())).narrative).toContain('placeholder');
        expect(Date.now() - since).toBeLessThan(15_000);
      },
      40_000,
    );

    it('ends the call to the model when nobody waits any more (svc-089-02)', async () => {
      resolvedOk('platform');
      const left = new AbortController();
      let ended = false;
      complete.mockImplementation((_req: unknown, signal: AbortSignal) => {
        setImmediate(() => left.abort());
        return hangs(signal).finally(() => (ended = true));
      });
      await svc.generateQuoteText(input({ signal: left.signal }));
      expect(ended).toBe(true);
    });

    it('drafts once for the same flow and estimate, again when they change, and keeps no canned text (svc-089-03)', async () => {
      resolvedOk('platform');
      complete.mockRejectedValueOnce(new Error('overloaded'));
      await svc.generateQuoteText(input());
      const text = await svc.generateQuoteText(input());
      expect(await svc.generateQuoteText(input())).toEqual(text);
      expect(complete).toHaveBeenCalledTimes(2);
      await svc.generateQuoteText(input({ componentBreakdown: [{ type: 'HttpRequest', minutesLow: 11, minutesHigh: 20 }] }));
      await svc.generateQuoteText(input({ organizationId: '00000000-0000-4000-8000-000000000003' }));
      expect(complete).toHaveBeenCalledTimes(4);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
      await svc.generateQuoteText(input());
      expect(complete).toHaveBeenCalledTimes(5);
      jest.mocked(Date.now).mockRestore();
    });
  });
});
