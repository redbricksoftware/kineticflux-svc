import { recorderWithSlowTokenSvc } from '../../../test/helpers/usageOutboxKit.js';
import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type Anthropic from '@anthropic-ai/sdk';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { OrgConversationTitleService, sanitizeTitle } from './org-conversation-title.service.js';
import { AnthropicProvider } from '../llm/anthropic.provider.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import type { AssistConversation } from '../entities/assist-conversation.entity.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { AssistUsageRecorder } from '../usage/assistUsageRecorder.service.js';
import type { SseSink } from './assist-stream.service.js';

const ORG = 'org-1';
const CONV = 'conv-1';
const MODEL = 'claude-haiku-5-5';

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

  const create = makeCreate(createImpl ?? (() => Promise.resolve({ content: [{ type: 'text', text: 'A Great Title' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 4 } })));
  // Wrap the fake Anthropic client in a real AnthropicProvider — generateAndPersist
  // now takes an LlmProvider and calls llm.complete() (which calls messages.create).
  const llm = new AnthropicProvider({ messages: { create } } as unknown as Anthropic);

  const keepAssistUsage = jest.fn().mockResolvedValue('posted');
  const svc = new OrgConversationTitleService(convRepo, emitter, cost, { keepAssistUsage } as unknown as AssistUsageRecorder);

  const sinkEvents: Array<{ type: string; [k: string]: unknown }> = [];
  const sink: SseSink = { emit: (e) => sinkEvents.push(e), close: jest.fn() };

  return { svc, convRepo, update, events, emitter, cost, cache, create, llm, keepAssistUsage, sink, sinkEvents };
}

/** The generateAndPersist argument object, with the per-test bits overridable. */
function args(h: ReturnType<typeof build>, over: Partial<Parameters<OrgConversationTitleService['generateAndPersist']>[0]> = {}) {
  return { llm: h.llm, provider: AssistProviderENUM.ANTHROPIC, modelId: MODEL, source: 'platform' as const, orgId: ORG, conversationId: CONV, userText: 'x', sink: h.sink, ...over };
}

describe('OrgConversationTitleService.generateAndPersist', () => {
  it('happy path: calls messages.create with low effort, room to think + the user text, persists the sanitized title, emits CONVERSATION_TITLED with usage+cost, and emits conversation-title on the sink', async () => {
    const h = build();
    await h.svc.generateAndPersist(args(h, { userText: 'Add a Slack notifier after the filter' }));

    expect(h.create).toHaveBeenCalledTimes(1);
    const [body, opts] = h.create.mock.calls[0] as [{ model: string; max_tokens: number; output_config: unknown; messages: Array<{ role: string; content: string }> }, { signal?: AbortSignal }];
    expect(body.model).toBe(MODEL);
    expect(body.max_tokens).toBe(2048);
    expect(body.output_config).toEqual({ effort: 'low' });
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
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: '"Slack   Notifier   Flow"\nSecond line the model should not have sent' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } }));
    await h.svc.generateAndPersist(args(h));
    expect(h.update).toHaveBeenCalledWith({ id: CONV, organizationId: ORG }, { title: 'Slack Notifier Flow' });
  });

  it('truncates a sanitized title over 80 chars', async () => {
    const long = 'x'.repeat(120);
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: long }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    await h.svc.generateAndPersist(args(h));
    const [, partial] = h.update.mock.calls[0] as [unknown, { title: string }];
    expect(partial.title).toHaveLength(80);
    expect(partial.title).toBe('x'.repeat(80));
  });

  it('model returns empty/whitespace-only text: no update, no events, no sink emit, resolves', async () => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: '   \n  ' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    await expect(h.svc.generateAndPersist(args(h))).resolves.toBeUndefined();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);
    expect(h.sinkEvents).toHaveLength(0);
  });

  // ─── metering (site C) ────────────────────────────────────────────────────
  //
  // Title generation is a real LLM call on the org's dime that was never
  // metered: its usage went into an event with zero subscribers and was never
  // persisted or billed. It carries its own idempotency key rather than folding
  // into the turn, because it runs CONCURRENTLY with the turn on a different
  // provider call — there is no assistant message row it belongs to.

  it('keeps what token-svc does not take, without the title or the prompt, and does not wait for the post (D105)', async () => {
    const h = build();
    const { recorder, kept, refuse } = recorderWithSlowTokenSvc();
    const svc = new OrgConversationTitleService(h.convRepo, h.emitter, h.cost, recorder);
    await svc.generateAndPersist(args(h, { userText: 'a private prompt' }));
    expect(kept).toEqual([
      {
        orgId: ORG,
        name: 'assist_title',
        occurredAt: expect.any(String) as string,
        llm: 'anthropic',
        model: MODEL,
        inputTokens: '10',
        outputTokens: '4',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: `assist-title:${CONV}`,
        payer: { source: 'PLATFORM' },
        metadata: { conversationId: CONV, assistPlatformKey: true },
      },
    ]);
    refuse();
  });

  it('meters the title call under a per-conversation idempotency key', async () => {
    const h = build();
    await h.svc.generateAndPersist(args(h, { source: 'platform' }));

    expect(h.keepAssistUsage).toHaveBeenCalledTimes(1);
    expect((h.keepAssistUsage.mock.calls as unknown as unknown[][])[0][0]).toMatchObject({
      organizationId: ORG,
      eventName: 'assist_title',
      idempotencyKey: `assist-title:${CONV}`,
      source: 'platform',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: MODEL,
      usage: { inputTokens: 10, outputTokens: 4, cacheCreationTokens: 0, cacheReadTokens: 0 },
    });
  });

  it('threads the funding source through, so a BYO org is recorded and not charged', async () => {
    const h = build();
    await h.svc.generateAndPersist(args(h, { source: 'org' }));
    expect((h.keepAssistUsage.mock.calls as unknown as unknown[][])[0][0]).toMatchObject({ source: 'org' });
  });

  // The tokens burned whether or not the reply survived sanitizing. Metering
  // only the titles we KEPT would silently under-bill every model that answered
  // with an empty string or a quote-only line.
  it('meters even when the reply sanitizes to nothing — the tokens were still spent', async () => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: '   \n  ' }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 1 } }));
    await h.svc.generateAndPersist(args(h));

    expect(h.update).not.toHaveBeenCalled();
    expect(h.keepAssistUsage).toHaveBeenCalledTimes(1);
    expect((h.keepAssistUsage.mock.calls as unknown as unknown[][])[0][0]).toMatchObject({ usage: { inputTokens: 9, outputTokens: 1 } });
  });

  it.each(['max_tokens', 'refusal'])('keeps the fallback title, but meters, when the reply ended with %s', async (stop_reason) => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: 'Half a ti' }], stop_reason, usage: { input_tokens: 9, output_tokens: 1 } }));
    await h.svc.generateAndPersist(args(h));

    expect(h.update).not.toHaveBeenCalled();
    expect(h.keepAssistUsage).toHaveBeenCalledTimes(1);
  });

  it('posts nothing when the call reported no tokens at all', async () => {
    const h = build(() => Promise.resolve({ content: [{ type: 'text', text: 'Fine Title' }], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } }));
    await h.svc.generateAndPersist(args(h));

    expect(h.update).toHaveBeenCalled();
    expect(h.keepAssistUsage).not.toHaveBeenCalled();
  });

  // Titling is decorative; billing is not allowed to break it. The recorder
  // never throws by contract, but this pins the ordering too — the title is
  // persisted and streamed before metering is even attempted.
  it('a metering failure never breaks titling', async () => {
    const h = build();
    h.keepAssistUsage.mockRejectedValueOnce(new Error('token-svc exploded'));

    await expect(h.svc.generateAndPersist(args(h))).resolves.toBeUndefined();
    expect(h.update).toHaveBeenCalledWith({ id: CONV, organizationId: ORG }, { title: 'A Great Title' });
    expect(h.sinkEvents).toHaveLength(1);
  });

  it('meters a response it could not use', async () => {
    const h = build(() => Promise.resolve({ content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 1 } }));
    await h.svc.generateAndPersist(args(h));
    expect(h.keepAssistUsage).toHaveBeenCalledTimes(1);
    expect((h.keepAssistUsage.mock.calls as unknown as unknown[][])[0][0]).toMatchObject({ usage: { inputTokens: 9, outputTokens: 1 } });
  });

  it('does not meter a call that never happened (provider threw)', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const h = build(() => Promise.reject(new Error('anthropic down')));
      await h.svc.generateAndPersist(args(h));
      expect(h.keepAssistUsage).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('client throw: resolves silently, logs a warning, no update, no events', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const h = build(() => Promise.reject(new Error('anthropic down')));
      await expect(h.svc.generateAndPersist(args(h))).resolves.toBeUndefined();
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
