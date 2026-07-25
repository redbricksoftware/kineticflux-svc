import { Injectable, Logger } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { buildLlmProvider, apiKeyCredential } from '../../assist/llm/provider.factory.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { ProServiceLLMProvider, QuoteText, QuoteTextInput } from './pro-service-llm-provider.interface.js';

const CANNED_FALLBACK: QuoteText = {
  headlineSummary: 'Pro-service estimate (preview).',
  narrative: '<placeholder — Assist provider not configured>',
  conversationSummary: null,
};

// SVC-PERF-012: wall-clock cap for the synchronous quote-draft LLM call (preview()).
const QUOTE_LLM_TIMEOUT_MS = 30_000;
const SYSTEM_PROMPT =
  'You draft a 1-paragraph headline summary (<=240 chars) and a 3-paragraph narrative for a professional services quote. ' +
  'Inputs: flow name, per-component minute breakdown. ' +
  'Tone: factual, no time/cost commitments. Never include prices or commit to delivery dates. ' +
  'Respond with a JSON object only — no markdown fences, no commentary — matching this schema exactly: ' +
  '{"headlineSummary": "<string, <=240 chars>", "narrative": "<string, 3 paragraphs>", "conversationSummary": "<string or null>"}';

@Injectable()
export class AssistConfigProServiceLLMProvider implements ProServiceLLMProvider {
  private readonly logger = new Logger(AssistConfigProServiceLLMProvider.name);

  constructor(private readonly assistConfig: AssistConfigService) {}

  async generateQuoteText(input: QuoteTextInput): Promise<QuoteText> {
    if (!input.organizationId) {
      this.logger.warn('generateQuoteText: no organizationId — returning canned fallback');
      return CANNED_FALLBACK;
    }

    let resolved: { provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null };
    try {
      const r = await this.assistConfig.resolveForOrg(input.organizationId);
      if (r.status !== 'OK') {
        this.logger.warn(`generateQuoteText: resolveForOrg status=${r.status} — returning canned fallback`);
        return CANNED_FALLBACK;
      }
      resolved = { provider: r.provider, modelId: r.modelId, apiKey: r.apiKey, baseUrl: r.baseUrl ?? null };
    } catch (err) {
      this.logger.warn(`generateQuoteText: config resolution error — returning canned fallback: ${(err as Error).message}`);
      return CANNED_FALLBACK;
    }

    const breakdownText = input.componentBreakdown.map((c) => `- ${c.type}: ${c.minutesLow}-${c.minutesHigh} min`).join('\n');
    const userPrompt = `Flow: ${input.flowName}\nBreakdown:\n${breakdownText}`;

    try {
      // Select the org's configured provider (Anthropic / OpenAI / Ollama) via the
      // shared factory, so an OpenAI-configured org drafts quotes on OpenAI. The
      // adapter applies prompt caching on non-Ollama providers (cacheable flag).
      const provider = await buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) });

      const response = await provider.complete(
        {
          modelId: resolved.modelId,
          system: { text: SYSTEM_PROMPT, cacheable: resolved.provider !== AssistProviderENUM.OLLAMA },
          messages: [{ role: 'user', content: [{ kind: 'text', text: userPrompt }] }],
          maxOutputTokens: 1024,
        },
        // SVC-PERF-012: this quote draft is awaited synchronously inside preview(); a hung
        // provider must not stall the request for the SDK's ~10-min default. Bound it — on
        // timeout the SDK aborts, the catch below returns CANNED_FALLBACK. (complete() also
        // carries an SDK-level timeout as a second layer.)
        AbortSignal.timeout(QUOTE_LLM_TIMEOUT_MS),
      );

      return this.parseAndValidate(response.text);
    } catch (err) {
      this.logger.warn(`generateQuoteText: LLM call failed — returning canned fallback: ${(err as Error).message}`);
      return CANNED_FALLBACK;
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
