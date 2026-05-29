import { Injectable, Logger } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { ProServiceLLMProvider, QuoteText, QuoteTextInput } from './pro-service-llm-provider.interface.js';

const CANNED_FALLBACK: QuoteText = {
  headlineSummary: 'Pro-service estimate (preview).',
  narrative: '<placeholder — Assist provider not configured>',
  conversationSummary: null,
};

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
      const anthropic = new Anthropic({
        apiKey: resolved.apiKey,
        ...(resolved.baseUrl ? { baseURL: resolved.baseUrl } : {}),
      });

      // Use non-streaming messages API for a one-shot JSON response.
      // Mirror AssistService: apply prompt caching on non-Ollama providers.
      const systemContent = resolved.provider === AssistProviderENUM.OLLAMA ? ([{ type: 'text', text: SYSTEM_PROMPT }] as never) : ([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] as never);

      const response = await anthropic.messages.create({
        model: resolved.modelId,
        max_tokens: 1024,
        system: systemContent,
        messages: [{ role: 'user', content: userPrompt }],
      });

      const rawText = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');

      return this.parseAndValidate(rawText);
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
