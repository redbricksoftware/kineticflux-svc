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
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'claude-x', system: { text: 's', cacheable: true }, messages: [], tools: [], maxOutputTokens: 4096, effort: 'low' }, new AbortController().signal)) {
      if (ev.type !== 'activity') events.push(ev);
    }
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'usage', 'tool-call', 'stop']);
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
    for await (const ev of p.streamTurn({ modelId: 'claude-opus-5-6', system: { text: 's', cacheable: true }, messages: [], tools: [], maxOutputTokens: 4096, effort: 'low' }, new AbortController().signal)) {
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
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'claude-x', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 4096, effort: 'low' }, new AbortController().signal)) {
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
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
    const p = new AnthropicProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'm', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 10, effort: 'low' }, new AbortController().signal)) {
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
            stop_reason: 'end_turn',
            usage: { input_tokens: 3, output_tokens: 1 },
          }),
      },
    } as never;
    const p = new AnthropicProvider(client);
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(res.text).toBe('ab');
    expect(res.usage.inputTokens).toBe(3);
    expect(res.usage.outputTokens).toBe(1);
    expect(res.toolCalls).toEqual([]);
  });

  it('returns an empty toolCalls array when no tools are requested', async () => {
    const client = { messages: { create: () => Promise.resolve({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: {} }) } } as never;
    const p = new AnthropicProvider(client);
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(res.toolCalls).toEqual([]);
  });

  // Community-template LLM screen hardening: forced structured-output tool-use
  // (mirrors eval-svc's judge driver `tool_choice: { type: 'any' }`).
  it('keeps tool_choice:any for Ollama and extracts tool_use blocks into toolCalls', async () => {
    const create = jest.fn().mockResolvedValue({
      content: [{ type: 'tool_use', id: 'tu_1', name: 'record_verdict', input: { verdict: 'CLEAN' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client, 'ollama');
    const tools = [{ name: 'record_verdict', description: 'd', parametersJsonSchema: { type: 'object' } }];
    const res = await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, effort: 'low', tools, forceToolUse: 'ANY' }, new AbortController().signal);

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
    const create = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client);
    const tools = [{ name: 'x', description: 'd', parametersJsonSchema: { type: 'object' } }];
    await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, effort: 'low', tools }, new AbortController().signal);

    const call = (create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(call.tool_choice).toBeUndefined();
  });

  // SVC-PERF-014: complete() now carries a wall-clock timeout (streamTurn already had 90s).
  it('SVC-PERF-014: passes a wall-clock timeout to complete()', async () => {
    const create = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
    const client = { messages: { create } } as never;
    const p = new AnthropicProvider(client);
    await p.complete({ modelId: 'claude-x', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-x' }), expect.objectContaining({ timeout: 120_000 }));
  });
});

const TURN = { modelId: 'claude-opus-5-6', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'medium' as const };

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

/** One whole message: thinking, then text, then a tool call. */
function toolMessage(stopReason: string): unknown[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'On it.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'add_node', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"x":1}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
}

it('makes a cache point after the part that stays and one after the part that changes (svc-011-12)', async () => {
  const stream = jest.fn(() => (async function* () {})());
  const p = new AnthropicProvider({ messages: { stream } } as never);
  await collect(p.streamTurn({ ...TURN, system: { text: 'stays', changing: 'changes', cacheable: true } }, new AbortController().signal)).catch(() => undefined);
  const cache_control = { type: 'ephemeral' };
  expect(stream).toHaveBeenCalledWith(
    expect.objectContaining({
      system: [
        { type: 'text', text: 'stays', cache_control },
        { type: 'text', text: 'changes', cache_control },
      ],
    }),
    expect.anything(),
  );
});

describe('AnthropicProvider — how a response ended', () => {
  it.each([
    ['refusal', 'refusal'],
    ['max_tokens', 'max_tokens'],
    ['model_context_window_exceeded', 'max_tokens'],
    ['schema_enforcement_failed', 'schema_enforcement_failed'],
  ])('streamTurn: %s emits usage and the reason, and no tool call', async (stopReason, reason) => {
    const events = await collect(new AnthropicProvider(fakeStreamClient(toolMessage(stopReason))).streamTurn(TURN, new AbortController().signal));
    expect(events.some((e) => e.type === 'tool-call')).toBe(false);
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ usage: { inputTokens: 4, outputTokens: 9 } });
    expect(events.at(-1)).toEqual({ type: 'stop', reason });
  });

  it('streamTurn: a stream cut off before its stop reason meters what it saw, then fails without running tools', async () => {
    const cut = toolMessage('tool_use').slice(0, -2);
    const events: LlmStreamEvent[] = [];
    await expect(
      (async () => {
        for await (const ev of new AnthropicProvider(fakeStreamClient(cut)).streamTurn(TURN, new AbortController().signal)) events.push(ev);
      })(),
    ).rejects.toThrow(/ended without a stop reason/);
    expect(events.some((e) => e.type === 'tool-call')).toBe(false);
    expect(events.some((e) => e.type === 'usage')).toBe(true);
  });

  it('streamTurn: a stream that fails half-way still reports the usage it saw, once', async () => {
    const stream = () => ({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { type: 'message_start', message: { usage: { input_tokens: 40, output_tokens: 1, cache_read_input_tokens: 7 } } };
        throw new Error('connection reset');
      },
    });
    const events: LlmStreamEvent[] = [];
    await expect(
      (async () => {
        for await (const ev of new AnthropicProvider({ messages: { stream } } as never).streamTurn(TURN, new AbortController().signal)) events.push(ev);
      })(),
    ).rejects.toThrow('connection reset');
    expect(events.filter((e) => e.type === 'usage')).toMatchObject([{ usage: { inputTokens: 40, outputTokens: 1, cacheReadTokens: 7 } }]);
  });

  it.each([[null], ['pause_turn']])('complete: a response with stop reason %s is an error that carries its usage', async (stop_reason) => {
    const create = jest.fn().mockResolvedValue({ content: [], stop_reason, usage: { input_tokens: 5, output_tokens: 2 } });
    const failed = new AnthropicProvider({ messages: { create } } as never).complete({ modelId: 'm', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    await expect(failed).rejects.toMatchObject({ name: 'LlmResponseError', usage: { inputTokens: 5, outputTokens: 2 } });
  });

  it('streamTurn: thinking and tool-argument events reach the consumer as activity, so a thinking model is not mistaken for a stalled one', async () => {
    const events = await collect(new AnthropicProvider(fakeStreamClient(toolMessage('tool_use'))).streamTurn(TURN, new AbortController().signal));
    expect(events[0]).toEqual({ type: 'activity' });
    expect(JSON.stringify(events.filter((e) => e.type !== 'stop'))).not.toContain('sig-1');
  });

  it.each(['refusal', 'max_tokens', 'schema_enforcement_failed'])('complete: %s returns usage and the reason, with no tool calls', async (stopReason) => {
    const create = jest.fn().mockResolvedValue({ content: [{ type: 'tool_use', id: 't', name: 'n', input: {} }], stop_reason: stopReason, usage: { input_tokens: 5, output_tokens: 2 } });
    const res = await new AnthropicProvider({ messages: { create } } as never).complete({ modelId: 'claude-opus-5-6', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(res).toMatchObject({ stopReason, toolCalls: [], usage: { inputTokens: 5, outputTokens: 2 } });
  });
});

describe('AnthropicProvider — request rules of the current Claude models', () => {
  function capture() {
    const bodies: Array<Record<string, unknown>> = [];
    const client = {
      messages: {
        create: (body: Record<string, unknown>) => {
          bodies.push(body);
          return Promise.resolve({ content: [], stop_reason: 'end_turn', usage: {} });
        },
        stream: (body: Record<string, unknown>) => {
          bodies.push(body);
          return (fakeStreamClient(toolMessage('tool_use')) as { messages: { stream: () => unknown } }).messages.stream();
        },
      },
    } as never;
    return { bodies, client };
  }
  const tools = [{ name: 'v', description: 'd', parametersJsonSchema: { type: 'object', additionalProperties: false }, strict: true }];

  it('never forces a tool: asks with auto and a strict schema instead', async () => {
    const { bodies, client } = capture();
    await new AnthropicProvider(client).complete({ modelId: 'claude-opus-5-6', messages: [], maxOutputTokens: 100, effort: 'low', tools, forceToolUse: 'ANY' }, new AbortController().signal);
    expect(bodies[0].tool_choice).toEqual({ type: 'auto' });
    expect(bodies[0].tools).toEqual([{ name: 'v', description: 'd', input_schema: { type: 'object', additionalProperties: false }, strict: true }]);
  });

  it('sends the effort the caller chose', async () => {
    const { bodies, client } = capture();
    const p = new AnthropicProvider(client);
    await collect(p.streamTurn(TURN, new AbortController().signal));
    await p.complete({ modelId: 'claude-haiku-5-5', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(bodies.map((b) => b.output_config)).toEqual([{ effort: 'medium' }, { effort: 'low' }]);
  });

  it('sends Ollama neither effort nor strict, which only the Anthropic API knows', async () => {
    const { bodies, client } = capture();
    const p = new AnthropicProvider(client, 'ollama');
    const events = await collect(p.streamTurn({ ...TURN, tools }, new AbortController().signal));
    expect(bodies[0]).not.toHaveProperty('output_config');
    expect(JSON.stringify(bodies[0].tools)).not.toContain('strict');
    expect(events.at(-1)).toEqual({ type: 'stop', reason: 'complete' });
  });

  it('sends the assistant message back whole within a turn, thinking signature included', async () => {
    const { bodies, client } = capture();
    const p = new AnthropicProvider(client);
    const stop = (await collect(p.streamTurn(TURN, new AbortController().signal))).at(-1) as Extract<LlmStreamEvent, { type: 'stop' }>;
    const messages: LlmMessage[] = [
      { role: 'user', content: [{ kind: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ kind: 'tool_use', id: 't1', name: 'add_node', input: { x: 1 } }], replay: stop.replay },
      { role: 'user', content: [{ kind: 'tool_result', toolUseId: 't1', content: 'ok' }] },
    ];
    await collect(p.streamTurn({ ...TURN, messages }, new AbortController().signal));
    expect((bodies[1].messages as unknown[])[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig-1' },
        { type: 'text', text: 'On it.' },
        { type: 'tool_use', id: 't1', name: 'add_node', input: { x: 1 } },
      ],
    });
  });

  it('ignores a replay that another vendor produced', () => {
    const m: LlmMessage = { role: 'assistant', content: [{ kind: 'text', text: 'hi' }], replay: { vendor: 'openai', items: [{ type: 'reasoning' }] } };
    expect(toAnthropicWire([m])).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }]);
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
