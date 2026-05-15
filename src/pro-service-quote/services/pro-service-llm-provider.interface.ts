export interface QuoteTextInput {
  flowName: string;
  componentBreakdown: { type: string; minutesLow: number; minutesHigh: number }[];
  chatHistory?: string;
  /** Optional: the organization ID of the requesting user. Used by AssistConfig-backed providers to resolve the active LLM key. */
  organizationId?: string;
}

export interface QuoteText {
  headlineSummary: string;
  narrative: string;
  conversationSummary: string | null;
}

export const PRO_SERVICE_LLM_PROVIDER = Symbol('PRO_SERVICE_LLM_PROVIDER');

export interface ProServiceLLMProvider {
  generateQuoteText(input: QuoteTextInput): Promise<QuoteText>;
}
