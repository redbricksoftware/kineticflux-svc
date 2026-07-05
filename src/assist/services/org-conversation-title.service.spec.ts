import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type Anthropic from '@anthropic-ai/sdk';
import { OrgConversationTitleService, sanitizeTitle } from './org-conversation-title.service.js';
import { AnthropicProvider } from '../llm/anthropic.provider.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import type { AssistConversation } from '../entities/assist-conversation.entity.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SseSink } from './assist-stream.service.js';

const ORG = 'org-1';
const CONV = 'conv-1';
const MODEL = 'claude-haiku-4-5';

function makeCreate(impl: () => Promise<unknown>): jest.Mock {
  return jest.fn(impl);
}

function build(createImpl?: () => Promise<unknown>) {
  const update = jest.fn().mockResolvedValue({ affected: 1 });
  const convRepo = { update } as unknown as Repository<AssistConversation>;

  const events: Array<{ name: string; payload: unknown }> = [];
  const emitter = {
    emit: (name: string, payload: unknown) => {
      events.push({ name, payload });
      return true;
    },
  } as unknown as KFEventEmitterV2;

  // Pricing: 1 USD / Mtok input, 5 USD / Mtok output — chosen so the expected
  // cost has an exact, easy-to-check decimal result.
  const cache = {
    lookup: jest.fn(() => ({ inputPerMtok: 1, outputPerMtok: 5 })),
    isKnown: jest.fn(() => true),
    list: jest.fn(() => []),
  };
  const cost = new CostCalculatorService(cache as never);

  const create = makeCreate(createImpl ?? (() => Promise.resolve({ content: [{ type: 'text', text: 'A Great Title' }], usage: { input_tokens: 10, output_tokens: 4 } })));
  // Wrap the fake Anthropic client in a real AnthropicProvider — generateAndPersist
  // now takes an LlmProvider and calls provider.complete() (which calls messages.create).
  const provider = new AnthropicProvider({ messages: { create } } as unknown as Anthropic);

  const svc = new OrgConversationTitleService(convRepo, emitter, cost);

  const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
  const sink: SseSink = { emit: (e) => sinkEvents.push(e), close: jest.fn() };

  return { svc, convRepo, update, events, emitter, cost, cache, create, provider, sink, sinkEvents };
}

describe('OrgConversationTitleService.generateAndPersist', () => {
  it('happy path: calls messages.create with max_tokens 32 + the user text, persists the sanitized title, emits CONVERSATION_TITLED with usage+cost, and emits conversation-title on the sink', async () => {
    const h = build();
    await h.svc.generateAndPersist({ provider: h.provider, modelId: MODEL, orgId: ORG, conversationId: CONV, userText: 'Add a Slack notifier after the filter', sink: h.sink });

    expect(h.create).toHaveBeenCalledTimes(1);
    const [body, opts] = h.create.mock.calls[0] as [{ model: string; max_tokens: number; messages: Array<{ role: string; content: string }> }, { signal?: AbortSignal }];
    expect(body.model).toBe(MODEL);
    expect(body.max_tokens).toBe(32);
    expect(body.messages).toEqual([{ role: 'user', content: 'Add a Slack notifier after the filter' }]);
    expect(opts?.signal).toBeInstanceOf(AbortSignal);

    expect(h.update).toHaveBeenCalledWith({ id: CONV, organizationId: ORG }, { title: 'A Great Title' });

    const titled = h.events.find((e) => e.name === ASSIST_EVENTS.CONVERSATION_TITLED);
    expect(titled).toMatchObject({
      name: 'assist.conversation.titled',
      payload: { conversationId: CONV, organizationId: ORG, title: 'A Great Title', inputTokens: 10, outputTokens: 4, costUsd: '0.000030', modelId: MODEL },
    });

    expect(h.sinkEvents).toEqual([{ type: 'conversation-title', messageId: '', conversationId: CONV, title: 'A Great Title' }]);
  });

  it('sanitizes a quoted, multiline model reply (quotes stripped, first line only, collapsed whitespace)', async () => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: '"Slack   Notifier   Flow"\nSecond line the model should not have sent' }], usage: { input_tokens: 5, output_tokens: 5 } }));
    await h.svc.generateAndPersist({ provider: h.provider, modelId: MODEL, orgId: ORG, conversationId: CONV, userText: 'x', sink: h.sink });
    expect(h.update).toHaveBeenCalledWith({ id: CONV, organizationId: ORG }, { title: 'Slack Notifier Flow' });
  });

  it('truncates a sanitized title over 80 chars', async () => {
    const long = 'x'.repeat(120);
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: long }], usage: { input_tokens: 1, output_tokens: 1 } }));
    await h.svc.generateAndPersist({ provider: h.provider, modelId: MODEL, orgId: ORG, conversationId: CONV, userText: 'x', sink: h.sink });
    const [, partial] = h.update.mock.calls[0] as [unknown, { title: string }];
    expect(partial.title).toHaveLength(80);
    expect(partial.title).toBe('x'.repeat(80));
  });

  it('model returns empty/whitespace-only text: no update, no events, no sink emit, resolves', async () => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: '   \n  ' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    await expect(h.svc.generateAndPersist({ provider: h.provider, modelId: MODEL, orgId: ORG, conversationId: CONV, userText: 'x', sink: h.sink })).resolves.toBeUndefined();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);
    expect(h.sinkEvents).toHaveLength(0);
  });

  it('client throw: resolves silently, logs a warning, no update, no events', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const h = build(() => Promise.reject(new Error('anthropic down')));
      await expect(h.svc.generateAndPersist({ provider: h.provider, modelId: MODEL, orgId: ORG, conversationId: CONV, userText: 'x', sink: h.sink })).resolves.toBeUndefined();
      expect(h.update).not.toHaveBeenCalled();
      expect(h.events).toHaveLength(0);
      expect(h.sinkEvents).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('sanitizeTitle', () => {
  it('strips wrapping quotes, keeps only the first line, collapses whitespace, trims', () => {
    expect(sanitizeTitle('"Hello   World"\nignored')).toBe('Hello World');
    expect(sanitizeTitle("'Single quoted'")).toBe('Single quoted');
    expect(sanitizeTitle('  spaced out  ')).toBe('spaced out');
  });

  it('returns null for empty/whitespace-only input', () => {
    expect(sanitizeTitle('')).toBeNull();
    expect(sanitizeTitle('   \n\t ')).toBeNull();
    expect(sanitizeTitle('""')).toBeNull();
  });

  it('caps at 80 chars', () => {
    const raw = 'y'.repeat(90);
    const result = sanitizeTitle(raw);
    expect(result).toHaveLength(80);
  });
});
