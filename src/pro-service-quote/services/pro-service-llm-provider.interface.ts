export interface QuoteTextInput {
  flowName: string;
  componentBreakdown: { type: string; minutesLow: number; minutesHigh: number }[];
  chatHistory?: string;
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
