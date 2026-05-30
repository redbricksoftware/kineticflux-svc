import { Injectable } from '@nestjs/common';
import { ProServiceLLMProvider, QuoteTextInput, QuoteText } from './pro-service-llm-provider.interface.js';

@Injectable()
export class StubProServiceLLMProvider implements ProServiceLLMProvider {
  generateQuoteText(_input: QuoteTextInput): Promise<QuoteText> {
    return Promise.resolve({
      headlineSummary: 'Pro-service estimate (preview).',
      narrative: '<placeholder — Assist provider not configured>',
      conversationSummary: null,
    });
  }
}
