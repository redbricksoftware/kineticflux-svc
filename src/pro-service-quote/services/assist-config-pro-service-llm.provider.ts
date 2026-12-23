import { Injectable, Logger } from '@nestjs/common';
import { AssistProviderENUM, uuidv7 } from '@kineticflux/shared-dto';
import { buildLlmProvider, apiKeyCredential, METERED_LLM_MAX_RETRIES } from '../../assist/llm/provider.factory.js';
import { LlmResponseError, type LlmProvider, type LlmUsage } from '../../assist/llm/types.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { AssistUsageRecorder } from '../../assist/usage/assistUsageRecorder.service.js';
import { proServiceQuoteUsageKey } from '../../assist/usage/assistUsageIdempotencyKey.js';
import { ProServiceLLMProvider, QuoteText, QuoteTextInput } from './pro-service-llm-provider.interface.js';

const CANNED_FALLBACK: QuoteText = {
  headlineSummary: 'Pro-service estimate (preview).',
  narrative: '<placeholder — Assist provider not configured>',
  conversationSummary: null,
};

// SVC-PERF-012: wall-clock cap for the draft that preview() waits for, from its start. The
// browser gives up after 20 s and asks again: the canned text must be there before (svc-089-02).
const QUOTE_DRAFT_TIMEOUT_MS = 12_000;

/** The same flow with the same estimate gets the draft it had: each one costs tokens (svc-089-03). */
const DRAFT_KEPT_MS = 60 * 60_000;
const MAX_KEPT_DRAFTS = 500;

/** `work`, or a rejection as soon as `signal` aborts. For what takes no signal itself. */
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const SYSTEM_PROMPT =
  'You draft a 1-paragraph headline summary (<=240 chars) and a 3-paragraph narrative for a professional services quote. ' +
  'Inputs: flow name, per-component minute breakdown. ' +
  'Tone: factual, no time/cost commitments. Never include prices or commit to delivery dates. ' +
  'Respond with a JSON object only — no markdown fences, no commentary — matching this schema exactly: ' +
  '{"headlineSummary": "<string, <=240 chars>", "narrative": "<string, 3 paragraphs>", "conversationSummary": "<string or null>"}';

@Injectable()
export class AssistConfigProServiceLLMProvider implements ProServiceLLMProvider {
  private readonly logger = new Logger(AssistConfigProServiceLLMProvider.name);
  /** The oldest first. */
  private readonly drafts = new Map<string, { text: QuoteText; until: number }>();

  constructor(
    private readonly assistConfig: AssistConfigService,
    private readonly usageRecorder: AssistUsageRecorder,
  ) {}

  /**
   * Test seam — overridden by direct property assignment in unit tests, matching
   * `CommunityTemplateLlmScreenService.buildProvider`. Without it a spec would
   * have to reach the real factory, which resolves and pins the target host and
   * so needs live DNS (the hermeticity bug fixed for AssistService at b26950a9).
   */
  // maxRetries=0: the quote call is metered (keepAssistUsage below), so an SDK
  // retry after the request reached the provider would double-generate on the
  // provider's bill. It is a single-shot call — no retry is intended.
  protected buildProvider = async (cfg: { provider: AssistProviderENUM; apiKey: string; baseUrl: string | null }): Promise<LlmProvider> =>
    buildLlmProvider({ provider: cfg.provider, credential: apiKeyCredential(cfg.apiKey, cfg.baseUrl) }, { maxRetries: METERED_LLM_MAX_RETRIES });

  async generateQuoteText(input: QuoteTextInput): Promise<QuoteText> {
    const { organizationId, flowId, flowName, componentBreakdown } = input;
    if (!organizationId) {
      this.logger.warn('generateQuoteText: no organizationId — returning canned fallback');
      return CANNED_FALLBACK;
    }
    const key = JSON.stringify([organizationId, flowId, flowName, componentBreakdown]);
    const kept = this.drafts.get(key);
    if (kept && kept.until > Date.now()) return kept.text;

    const text = await this.draft(input, organizationId);
    if (text !== CANNED_FALLBACK) {
      this.drafts.delete(key);
      this.drafts.set(key, { text, until: Date.now() + DRAFT_KEPT_MS });
      if (this.drafts.size > MAX_KEPT_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
    }
    return text;
  }

  private async draft(input: QuoteTextInput, organizationId: string): Promise<QuoteText> {
    const timeout = AbortSignal.timeout(QUOTE_DRAFT_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;

    // SVC-ARCH-023: `source` is retained (it used to be dropped here) because it
    // IS the billing decision. This draft runs on whatever key `resolveForOrg`
    // hands back, and for a platform-funded org that is the PLATFORM key — the
    // same spend the panel and popover now meter. Dropping `source` is what let
    // this call site burn platform tokens with no ledger row.
    let resolved: { provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' };
    try {
      const r = await until(signal, this.assistConfig.resolveForOrg(organizationId));
      if (r.status !== 'OK') {
        this.logger.warn(`generateQuoteText: resolveForOrg status=${r.status} — returning canned fallback`);
        return CANNED_FALLBACK;
      }
      resolved = { provider: r.provider, modelId: r.modelId, apiKey: r.apiKey, baseUrl: r.baseUrl ?? null, source: r.source };
    } catch (err) {
      this.logger.warn(`generateQuoteText: config resolution error — returning canned fallback: ${(err as Error).message}`);
      return CANNED_FALLBACK;
    }

    const breakdownText = input.componentBreakdown.map((c) => `- ${c.type}: ${c.minutesLow}-${c.minutesHigh} min`).join('\n');
    const userPrompt = `Flow: ${input.flowName}\nBreakdown:\n${breakdownText}`;

    // Minted before the call and shared by everything below, so the meter keys on
    // one value per unit of work. Not a durable row id — a preview persists
    // nothing (the quote row is only written by submit()) — which is the same
    // situation the popover is in, and it takes the same answer.
    const requestId = uuidv7();

    // Set the moment the provider returns: from then on the tokens are spent and
    // owed to token-svc, whatever the draft turns out to be worth. Held outside
    // the try so an unparseable reply — which returns CANNED_FALLBACK rather than
    // throwing — cannot skip the meter.
    let usage: LlmUsage | null = null;
    try {
      // Select the org's configured provider (Anthropic / OpenAI / Ollama) via the
      // shared factory, so an OpenAI-configured org drafts quotes on OpenAI. The
      // adapter applies prompt caching on non-Ollama providers (cacheable flag).
      const provider = await until(signal, this.buildProvider(resolved));

      const response = await provider.complete(
        {
          modelId: resolved.modelId,
          system: { text: SYSTEM_PROMPT, cacheable: resolved.provider !== AssistProviderENUM.OLLAMA },
          messages: [{ role: 'user', content: [{ kind: 'text', text: userPrompt }] }],
          // Reasoning counts towards the cap; the draft itself is a few hundred tokens.
          maxOutputTokens: 8192,
          effort: 'low',
        },
        // SVC-PERF-012: this quote draft is awaited synchronously inside preview(); a hung
        // provider must not stall the request for the SDK's ~10-min default. Bound it — on
        // timeout the SDK aborts, the catch below returns CANNED_FALLBACK. (complete() also
        // carries an SDK-level timeout as a second layer.)
        signal,
      );
      usage = response.usage;
      if (response.stopReason !== 'complete') {
        this.logger.warn(`generateQuoteText: response ended with ${response.stopReason} — returning canned fallback`);
        return CANNED_FALLBACK;
      }

      return this.parseAndValidate(response.text);
    } catch (err) {
      if (err instanceof LlmResponseError) usage = err.usage;
      this.logger.warn(`generateQuoteText: LLM call failed — returning canned fallback: ${(err as Error).message}`);
      return CANNED_FALLBACK;
    } finally {
      // A call that got no response leaves `usage` null and there is nothing to
      // bill; every other exit burned real tokens and gets metered.
      if (usage) await this.meterQuoteSpend({ organizationId, flowId: input.flowId, requestId, resolved }, usage);
    }
  }

  /**
   * Meter one quote draft's spend on token-svc.
   *
   * Guarded and never rethrown: this runs in the request's `finally`, so a throw
   * here would replace the real outcome with a billing failure — and a quote
   * preview must not fail because the meter is down. `keepAssistUsage` already
   * promises not to throw; this exists so a regression in that promise degrades
   * to an unbilled draft.
   *
   * No credit GATE accompanies this (unlike the panel turn and the popover, which
   * both call `assertCreditsAvailable`). RULED (ruling #19, ASSIST-PLATFORM-COST-
   * CENTER): the gating question is moot now that no org is charged. Gating a
   * quote preview on a balance would refuse the customer at zero credits —
   * precisely when they are trying to give us money for paid implementation work.
   */
  private async meterQuoteSpend(ctx: { organizationId: string; flowId?: string; requestId: string; resolved: { provider: AssistProviderENUM; modelId: string; source: 'user' | 'org' | 'platform' } }, usage: LlmUsage): Promise<void> {
    // A provider that reported nothing has nothing to bill; a zero-token event is
    // ledger noise.
    if (usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens === 0) return;
    try {
      await this.usageRecorder.keepAssistUsage({
        organizationId: ctx.organizationId,
        eventName: 'pro_service_quote',
        idempotencyKey: proServiceQuoteUsageKey(ctx.requestId),
        source: ctx.resolved.source,
        // Ruling #19: a customer must never spend flux credits to receive a sales
        // quote from us. Platform-funded drafts are recorded at cost and absorbed
        // by the platform cost center rather than charged back. (Inert when the
        // org's own key resolved — that is BYO, already free to them.)
        platformBilling: 'COST_CENTER',
        provider: ctx.resolved.provider,
        modelId: ctx.resolved.modelId,
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          cacheReadTokens: usage.cacheReadTokens,
        },
        occurredAt: new Date(),
        metadata: ctx.flowId ? { flowId: ctx.flowId } : {},
      });
    } catch (e) {
      this.logger.warn(`pro-service-quote usage metering threw for request=${ctx.requestId}: ${(e as Error).message} — the quote stands, the spend is unbilled`);
    }
  }

  private parseAndValidate(rawText: string): QuoteText {
    try {
      // Strip any accidental markdown fences before parsing.
      const stripped = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/, '')
        .trim();
      const parsed = JSON.parse(stripped) as unknown;
      if (typeof parsed !== 'object' || parsed === null) return CANNED_FALLBACK;
      const obj = parsed as Record<string, unknown>;

      if (typeof obj.headlineSummary !== 'string' || obj.headlineSummary.length === 0) {
        this.logger.warn('generateQuoteText: missing headlineSummary — returning canned fallback');
        return CANNED_FALLBACK;
      }
      if (typeof obj.narrative !== 'string' || obj.narrative.length === 0) {
        this.logger.warn('generateQuoteText: missing narrative — returning canned fallback');
        return CANNED_FALLBACK;
      }

      const headlineSummary = obj.headlineSummary.slice(0, 240);
      const narrative = obj.narrative;
      const conversationSummary = typeof obj.conversationSummary === 'string' && obj.conversationSummary.length > 0 ? obj.conversationSummary : null;

      return { headlineSummary, narrative, conversationSummary };
    } catch {
      this.logger.warn('generateQuoteText: JSON parse error — returning canned fallback');
      return CANNED_FALLBACK;
    }
  }
}
