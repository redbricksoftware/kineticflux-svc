import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { buildSystemPrompt } from '../assist/prompts/system-prompt.template.js';
import { ASSIST_TOOLS, offeredAssistTools } from '../assist/tools/registry.js';
import { ProServiceQuoteAdminController } from './controllers/pro-service-quote-admin.controller.js';
import { ProServiceQuoteController } from './controllers/pro-service-quote.controller.js';
import { ProServiceQuotesEnabledGuard } from './guards/proServiceQuotesEnabled.guard.js';
import { ProServiceQuoteModule } from './pro-service-quote.module.js';

const QUOTE_TOOL = 'suggest_pro_service_quote';
const promptText = (): string => JSON.stringify(buildSystemPrompt({ canvasSummary: '', flowTemplateContext: '', availableTemplates: '' }).text);

describe('PRO_SERVICE_QUOTES_ENABLED', () => {
  const before = process.env.PRO_SERVICE_QUOTES_ENABLED;
  afterEach(() => {
    if (before === undefined) delete process.env.PRO_SERVICE_QUOTES_ENABLED;
    else process.env.PRO_SERVICE_QUOTES_ENABLED = before;
  });

  it('false: the addresses answer 404, and the assistant neither has the tool nor reads of it', () => {
    process.env.PRO_SERVICE_QUOTES_ENABLED = 'false';
    expect(() => new ProServiceQuotesEnabledGuard().canActivate()).toThrow(NotFoundException);
    expect(offeredAssistTools().map((tool) => String(tool.name))).not.toContain(QUOTE_TOOL);
    expect(offeredAssistTools()).toHaveLength(ASSIST_TOOLS.length - 1);
    expect(promptText()).not.toContain(QUOTE_TOOL);
  });

  it('unset: everything is there', () => {
    delete process.env.PRO_SERVICE_QUOTES_ENABLED;
    expect(new ProServiceQuotesEnabledGuard().canActivate()).toBe(true);
    expect(offeredAssistTools()).toEqual(ASSIST_TOOLS);
    expect(promptText()).toContain(QUOTE_TOOL);
  });

  it('guards both controllers', () => {
    for (const controller of [ProServiceQuoteController, ProServiceQuoteAdminController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toContain(ProServiceQuotesEnabledGuard);
    }
  });

  it('anything but true or false stops the start', () => {
    process.env.PRO_SERVICE_QUOTES_ENABLED = 'maybe';
    expect(() => new ProServiceQuoteModule()).toThrow(/PRO_SERVICE_QUOTES_ENABLED/);
  });
});
