import { Logger } from '@nestjs/common';
import { AnthropicProvider, toAnthropicWire } from './anthropic.provider.js';
import type { LlmMessage, LlmStreamEvent } from './types.js';

function fakeStreamClient(events: unknown[]): never {
  return {
    messages: {
      stream: () => ({
        async *[Symbol.asyncIterator]() {
          for (const e of events) {
            await Promise.resolve();
            yield e;
          }
        },
      }),
    },
  } as never;
}

describe('AnthropicProvider.streamTurn', () => {
  it('normalizes text + tool_use + usage into LlmStreamEvents (complete tool-call)', async () => {
    const client = fakeStreamClient([
      { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hel' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'add_node', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"x":1}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'claude-x', system: { text: 's', cacheable: true }, messages: [], tools: [], maxOutputTokens: 4096 }, new AbortController().signal)) {
      events.push(ev);
    }
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'tool-call', 'usage', 'stop']);
    const toolCall = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(toolCall).toEqual({ type: 'tool-call', id: 't1', name: 'add_node', input: { x: 1 } });
    const usage = events.find((e): e is Extract<LlmStreamEvent, { type: 'usage' }> => e.type === 'usage');
    expect(usage?.usage).toEqual({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 0, reasoningTokens: 0 });
  });

  it('accumulates usage from message_start (input/cache) + message_delta (output); message_stop carries none', async () => {
    // Realistic Anthropic streaming order (confirmed against @anthropic-ai/sdk
    // MessageStream): usage is delivered on message_start (input + cache tokens,
    // output_tokens=1 placeholder) and finalized on message_delta (real
    // output_tokens). message_stop carries NO usage. The old provider read
    // ev.usage off message_stop → always undefined → every streamed turn emitted
    // a zeroed usage event (SSE meter AND svc billing under-counted).
    const client = fakeStreamClient([
      { type: 'message_start', message: { usage: { input_tokens: 1200, output_tokens: 1, cache_creation_input_tokens: 800, cache_read_input_tokens: 15000 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 240 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'claude-opus-4-8', system: { text: 's', cacheable: true }, messages: [], tools: [], maxOutputTokens: 4096 }, new AbortController().signal)) {
      events.push(ev);
    }
    const usage = events.find((e): e is Extract<LlmStreamEvent, { type: 'usage' }> => e.type === 'usage');
    expect(usage?.usage).toEqual({ inputTokens: 1200, outputTokens: 240, cacheCreationTokens: 800, cacheReadTokens: 15000, reasoningTokens: 0 });
    // exactly one usage event, emitted immediately before stop
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(1);
    expect(events[events.length - 1]?.type).toBe('stop');
  });

  it('falls back to seed input when no input_json_delta arrives', async () => {
    const client = fakeStreamClient([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't9', name: 'publish_flow', input: { ready: true } } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'claude-x', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 4096 }, new AbortController().signal)) {
      events.push(ev);
    }
    const toolCall = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(toolCall?.input).toEqual({ ready: true });
  });
});

describe('AnthropicProvider — tool-input parse-fail logging (SVC-XUX-006)', () => {
  it('logs rawLen only, never the raw tool-input content, on a JSON parse failure', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const secretish = '{ not json AKIAIOSFODNN7EXAMPLE';
    const client = fakeStreamClient([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'x', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: secretish } },
      { type: 'content_block_stop', index: 0 },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'm', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 10 }, new AbortController().signal)) {
      events.push(ev);
    }
    const toolCall = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(toolCall?.input).toEqual({}); // parse failed → empty object
    const warn = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('input_json_delta parse failed'));
    expect(warn).toContain(`rawLen=${secretish.length}`);
    expect(warn).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(warn).not.toContain('not json');
    warnSpy.mockRestore();
  });
});

describe('AnthropicProvider.complete', () => {
  it('joins text blocks and maps usage', async () => {
    const client = {
      messages: {
        create: () =>
          Promise.resolve({
            content: [
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
            usage: { input_tokens: 3, output_tokens: 1 },
          }),
      },
    } as never;
    const p = new AnthropicProvider(client);
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100 }, new AbortController().signal);
    expect(res.text).toBe('ab');
    expect(res.usage.inputTokens).toBe(3);
    expect(res.usage.outputTokens).toBe(1);
    expect(res.toolCalls).toEqual([]);
  });

  it('returns an empty toolCalls array when no tools are requested', async () => {
    const client = { messages: { create: () => Promise.resolve({ content: [{ type: 'text', text: 'hi' }], usage: {} }) } } as never;
    const p = new AnthropicProvider(client);
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100 }, new AbortController().signal);
    expect(res.toolCalls).toEqual([]);
  });

  // Community-template LLM screen hardening: forced structured-output tool-use
  // (mirrors eval-svc's judge driver `tool_choice: { type: 'any' }`).
  it('forwards tools + tool_choice:any and extracts tool_use blocks into toolCalls', async () => {
    const create = jest.fn().mockResolvedValue({
      content: [{ type: 'tool_use', id: 'tu_1', name: 'record_verdict', input: { verdict: 'CLEAN' } }],
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client);
    const tools = [{ name: 'record_verdict', description: 'd', parametersJsonSchema: { type: 'object' } }];
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, tools, forceToolUse: 'ANY' }, new AbortController().signal);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [{ name: 'record_verdict', description: 'd', input_schema: { type: 'object' } }],
        tool_choice: { type: 'any' },
      }),
      expect.anything(),
    );
    expect(res.toolCalls).toEqual([{ id: 'tu_1', name: 'record_verdict', input: { verdict: 'CLEAN' } }]);
    expect(res.text).toBe('');
  });

  it('does not set tool_choice when forceToolUse is omitted, even with tools present', async () => {
    const create = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], usage: {} });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client);
    const tools = [{ name: 'x', description: 'd', parametersJsonSchema: { type: 'object' } }];
    await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, tools }, new AbortController().signal);

    const call = (create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(call.tool_choice).toBeUndefined();
  });

  // SVC-PERF-014: complete() now carries a wall-clock timeout (streamTurn already had 90s).
  it('SVC-PERF-014: passes a wall-clock timeout to complete()', async () => {
    const create = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], usage: {} });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client);
    await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100 }, new AbortController().signal);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-x' }), expect.objectContaining({ timeout: 60_000 }));
  });
});

describe('toAnthropicWire', () => {
  it('a tool_result-only user message still emits ONLY the tool_result array (unchanged)', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: [{ kind: 'tool_result', toolUseId: 'tu-1', content: '{"ok":true}' }] }];
    expect(toAnthropicWire(messages)).toEqual([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '{"ok":true}' }] }]);
  });

  it('a purely-text user message still emits a plain string content (unchanged)', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: [{ kind: 'text', text: 'hi' }] }];
    expect(toAnthropicWire(messages)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  // FLOWIO-TYPES-FU (e): the confirm-resume repair note is appended as a
  // sibling text block in the SAME user turn as the confirmed tool's
  // tool_result (assist.service.ts's confirmation-resume pre-step). Before
  // this fix, the tool_result branch filtered the content array down to ONLY
  // tool_result blocks — the note would have silently vanished before ever
  // reaching the model.
  it('FLOWIO-TYPES-FU (e): preserves a text block riding alongside a tool_result in the same user message', () => {
    const messages: LlmMessage[] = [
      {
        role: 'user',
        content: [
          { kind: 'tool_result', toolUseId: 'tu-1', content: '{"ok":true}' },
          { kind: 'text', text: 'System note: your last change was invalid.' },
        ],
      },
    ];
    expect(toAnthropicWire(messages)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: '{"ok":true}' },
          { type: 'text', text: 'System note: your last change was invalid.' },
        ],
      },
    ]);
  });

  it('preserves is_error alongside a sibling text block', () => {
    const messages: LlmMessage[] = [
      {
        role: 'user',
        content: [
          { kind: 'tool_result', toolUseId: 'tu-1', content: '{"error":true}', isError: true },
          { kind: 'text', text: 'note' },
        ],
      },
    ];
    expect(toAnthropicWire(messages)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: '{"error":true}', is_error: true },
          { type: 'text', text: 'note' },
        ],
      },
    ]);
  });
});
