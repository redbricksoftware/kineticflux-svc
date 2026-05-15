import { Inject, Injectable } from '@nestjs/common';
import { PRO_SERVICE_LLM_PROVIDER } from './pro-service-llm-provider.interface';
import type {
  ProServiceLLMProvider,
  QuoteText,
  QuoteTextInput,
} from './pro-service-llm-provider.interface';

@Injectable()
export class QuoteTextService {
  constructor(
    @Inject(PRO_SERVICE_LLM_PROVIDER)
    private readonly provider: ProServiceLLMProvider,
  ) {}

  generate(input: QuoteTextInput): Promise<QuoteText> {
    return this.provider.generateQuoteText(input);
  }
}
