export interface QuoteTextInput {
  flowName: string;
  componentBreakdown: { type: string; minutesLow: number; minutesHigh: number }[];
  chatHistory?: string;
  /** Optional: the organization ID of the requesting user. Used by AssistConfig-backed providers to resolve the active LLM key. */
  organizationId?: string;
  /**
   * Optional: the flow being quoted. Carried for metering metadata only — it is
   * the one non-user-content handle that makes a quote-draft ledger row traceable
   * back to what was drafted (`flowName` is user content and never leaves svc).
   */
  flowId?: string;
  /** Aborts when nobody waits for the text any more. */
  signal?: AbortSignal;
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
