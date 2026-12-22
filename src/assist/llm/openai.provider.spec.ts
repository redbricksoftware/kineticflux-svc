import { Logger } from '@nestjs/common';
import { OpenAiProvider } from './openai.provider.js';
import type { LlmMessage, LlmStreamEvent } from './types.js';

function fakeStreamClient(events: unknown[]): never {
  return {
    responses: {
      create: () =>
        Promise.resolve({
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

const TURN = { modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'medium' as const };

async function collect(it: AsyncIterable<LlmStreamEvent>): Promise<LlmStreamEvent[]> {
  const out: LlmStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe('OpenAiProvider.streamTurn', () => {
  it('normalizes text + function_call + usage into LlmStreamEvents', async () => {
    const client = fakeStreamClient([
      { type: 'response.output_text.delta', item_id: 'm1', delta: 'hel' },
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'add_node', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: '{"x":1}' },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'add_node', arguments: '{"x":1}' } },
      { type: 'response.completed', response: { usage: { input_tokens: 4, output_tokens: 2, input_tokens_details: { cached_tokens: 1 }, output_tokens_details: { reasoning_tokens: 3 } } } },
    ]);
    const p = new OpenAiProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)) {
      events.push(ev);
    }
    expect(events.filter((e) => e.type !== 'activity').map((e) => e.type)).toEqual(['text-delta', 'usage', 'tool-call', 'stop']);
    const tc = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(tc).toEqual({ type: 'tool-call', id: 'call_1', name: 'add_node', input: { x: 1 } });
    const u = events.find((e): e is Extract<LlmStreamEvent, { type: 'usage' }> => e.type === 'usage');
    // SVC-BUG-037: input_tokens=4 INCLUDES the 1 cached token, so the disjoint
    // neutral counters carry 3 fresh input + 1 cache-read (not 4 + 1).
    expect(u?.usage).toEqual({ inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 0, reasoningTokens: 3 });
  });

  it('throws on a response.failed event so the caller can handle it', async () => {
    const client = fakeStreamClient([{ type: 'response.failed', response: { error: { message: 'boom' } } }]);
    const p = new OpenAiProvider(client);
    const iter = p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    await expect(
      (async () => {
        for await (const _ of iter) void _;
      })(),
    ).rejects.toThrow(/response\.failed/);
  });

  // SVC-BUG-036: a token-cap truncation must NOT discard streamed content or escape metering.
  it('SVC-BUG-036: response.incomplete (max_output_tokens) records usage and ends gracefully with partial content', async () => {
    const client = fakeStreamClient([
      { type: 'response.output_text.delta', item_id: 'm1', delta: 'partial answer' },
      { type: 'response.incomplete', response: { usage: { input_tokens: 10, output_tokens: 5 }, incomplete_details: { reason: 'max_output_tokens' } } },
    ]);
    const p = new OpenAiProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)) events.push(ev);
    // Graceful: partial text preserved, usage recorded, stop — NOT a throw.
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'usage', 'stop']);
    expect(events.at(-1)).toEqual({ type: 'stop', reason: 'max_tokens' });
    const u = events.find((e): e is Extract<LlmStreamEvent, { type: 'usage' }> => e.type === 'usage');
    expect(u?.usage.inputTokens).toBe(10);
    expect(u?.usage.outputTokens).toBe(5);
  });

  it('SVC-BUG-036: a content_filter stop records usage and ends as a refusal', async () => {
    const client = fakeStreamClient([{ type: 'response.incomplete', response: { usage: { input_tokens: 3, output_tokens: 0 }, incomplete_details: { reason: 'content_filter' } } }]);
    const events = await collect(new OpenAiProvider(client).streamTurn(TURN, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(['usage', 'stop']);
    expect(events.at(-1)).toEqual({ type: 'stop', reason: 'refusal' });
  });

  it('SVC-BUG-036: response.failed records any usage the failed Response carries before throwing', async () => {
    const client = fakeStreamClient([{ type: 'response.failed', response: { error: { message: 'boom' }, usage: { input_tokens: 7, output_tokens: 0 } } }]);
    const p = new OpenAiProvider(client);
    const events: LlmStreamEvent[] = [];
    await expect(
      (async () => {
        for await (const ev of p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)) events.push(ev);
      })(),
    ).rejects.toThrow(/response\.failed/);
    expect(events.some((e) => e.type === 'usage')).toBe(true);
  });

  // SVC-PERF-013: match Anthropic's 90s wall-clock cap on the stream.
  it('SVC-PERF-013: passes a 90s wall-clock timeout to the OpenAI stream', async () => {
    const create = jest.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { type: 'response.completed', response: {} };
      },
    });
    const client = { responses: { create } } as never;
    const p = new OpenAiProvider(client);
    for await (const _ of p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)) void _;
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ stream: true }), expect.objectContaining({ timeout: 90_000 }));
  });

  it('logs rawLen only (never content) when function_call arguments fail to parse (SVC-XUX-006)', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const secretish = '{ not json AKIAIOSFODNN7EXAMPLE';
    const client = fakeStreamClient([
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'x', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: secretish },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'x', arguments: secretish } },
      { type: 'response.completed', response: {} },
    ]);
    const p = new OpenAiProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'gpt-6.2-sol', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)) events.push(ev);
    const tc = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(tc?.input).toEqual({});
    const warn = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('function_call_arguments parse failed'));
    expect(warn).toContain(`rawLen=${secretish.length}`);
    expect(warn).not.toContain('AKIAIOSFODNN7EXAMPLE');
    warnSpy.mockRestore();
  });
});

describe('OpenAiProvider.complete', () => {
  it('returns output_text + mapped usage', async () => {
    const client = {
      responses: {
        create: () => Promise.resolve({ output_text: 'ab', usage: { input_tokens: 3, output_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }),
      },
    } as never;
    const p = new OpenAiProvider(client);
    const res = await p.complete({ modelId: 'gpt-6.2-sol', messages: [], maxOutputTokens: 50, effort: 'low' }, new AbortController().signal);
    expect(res.text).toBe('ab');
    expect(res.usage.inputTokens).toBe(3);
    expect(res.usage.outputTokens).toBe(1);
    expect(res.toolCalls).toEqual([]);
  });

  // Community-template LLM screen hardening: forced structured-output tool-use
  // (Responses API `tool_choice: "required"` forces at least one function_call —
  // OpenAI's equivalent of Anthropic's `tool_choice: { type: 'any' }`).
  it('forwards tools + tool_choice:required and extracts function_call items into toolCalls', async () => {
    const create = jest.fn().mockResolvedValue({
      output_text: '',
      output: [{ type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'record_verdict', arguments: '{"verdict":"CLEAN"}' }],
      usage: {},
    });
    const client = { responses: { create } } as never;
    const p = new OpenAiProvider(client);
    const tools = [{ name: 'record_verdict', description: 'd', parametersJsonSchema: { type: 'object' } }];
    const res = await p.complete({ modelId: 'gpt-6.2-sol', messages: [], maxOutputTokens: 100, effort: 'low', tools, forceToolUse: 'ANY' }, new AbortController().signal);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [{ type: 'function', name: 'record_verdict', description: 'd', parameters: { type: 'object' }, strict: false }],
        tool_choice: 'required',
      }),
      expect.anything(),
    );
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'record_verdict', input: { verdict: 'CLEAN' } }]);
  });

  it('does not set tool_choice when forceToolUse is omitted, even with tools present', async () => {
    const create = jest.fn().mockResolvedValue({ output_text: 'ok', output: [], usage: {} });
    const client = { responses: { create } } as never;
    const p = new OpenAiProvider(client);
    const tools = [{ name: 'x', description: 'd', parametersJsonSchema: { type: 'object' } }];
    await p.complete({ modelId: 'gpt-6.2-sol', messages: [], maxOutputTokens: 100, effort: 'low', tools }, new AbortController().signal);

    const call = (create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(call.tool_choice).toBeUndefined();
  });

  // SVC-PERF-014: bound the single-shot completion (compaction/titles/quotes).
  it('SVC-PERF-014: passes a wall-clock timeout to complete()', async () => {
    const create = jest.fn().mockResolvedValue({ output_text: 'ok', output: [], usage: {} });
    const client = { responses: { create } } as never;
    const p = new OpenAiProvider(client);
    await p.complete({ modelId: 'gpt-6.2-sol', messages: [], maxOutputTokens: 50, effort: 'low' }, new AbortController().signal);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ store: false }), expect.objectContaining({ timeout: 120_000 }));
  });
});

describe('OpenAiProvider — reasoning models', () => {
  const REASONING = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc-1' };
  const CALL = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'add_node', arguments: '{"x":1}', status: 'completed' };
  const done = (type: string, response: Record<string, unknown> = {}) => [
    { type: 'response.output_item.done', item: REASONING },
    { type: 'response.output_item.done', item: CALL },
    { type, response },
  ];

  function capture(events: unknown[]) {
    const bodies: Array<Record<string, unknown>> = [];
    const client = {
      responses: {
        create: (body: Record<string, unknown>) => {
          bodies.push(body);
          return (fakeStreamClient(events) as { responses: { create: () => unknown } }).responses.create();
        },
      },
    } as never;
    return { bodies, client };
  }

  it('sends the effort the caller chose', async () => {
    const { bodies, client } = capture(done('response.completed'));
    await collect(new OpenAiProvider(client).streamTurn(TURN, new AbortController().signal));
    expect(bodies[0].reasoning).toEqual({ effort: 'medium' });
  });

  it('runs no tool call from a response cut off at the output cap', async () => {
    const { client } = capture(done('response.incomplete', { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 1, output_tokens: 1 } }));
    const events = await collect(new OpenAiProvider(client).streamTurn(TURN, new AbortController().signal));
    expect(events.some((e) => e.type === 'tool-call')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'stop', reason: 'max_tokens' });
  });

  it('a stream that ends without a final event fails and runs nothing', async () => {
    const { client } = capture([{ type: 'response.output_item.done', item: CALL }]);
    await expect(collect(new OpenAiProvider(client).streamTurn(TURN, new AbortController().signal))).rejects.toThrow(/ended without a final event/);
  });

  it('reports a refusal content part as a refusal', async () => {
    const { client } = capture([
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] } },
      { type: 'response.completed', response: {} },
    ]);
    expect((await collect(new OpenAiProvider(client).streamTurn(TURN, new AbortController().signal))).at(-1)).toEqual({ type: 'stop', reason: 'refusal' });
  });

  it('sends the output items back whole within a turn, encrypted reasoning included', async () => {
    const { bodies, client } = capture(done('response.completed'));
    const p = new OpenAiProvider(client);
    const events = await collect(p.streamTurn(TURN, new AbortController().signal));
    expect(JSON.stringify(events.filter((e) => e.type !== 'stop'))).not.toContain('enc-1');
    const stop = events.at(-1) as Extract<LlmStreamEvent, { type: 'stop' }>;
    await collect(
      p.streamTurn(
        {
          ...TURN,
          messages: [
            { role: 'assistant', content: [{ kind: 'tool_use', id: 'call_1', name: 'add_node', input: { x: 1 } }], replay: stop.replay },
            { role: 'user', content: [{ kind: 'tool_result', toolUseId: 'call_1', content: 'ok' }] },
          ],
        },
        new AbortController().signal,
      ),
    );
    expect(bodies[1].input).toEqual([REASONING, CALL, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }]);
  });

  it.each([
    [{ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'max_tokens'],
    [{ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }, 'refusal'],
  ])('complete: %j gives the reason, usage and no tool calls', async (state, stopReason) => {
    const create = jest.fn().mockResolvedValue({ ...state, output_text: '', output: [CALL], usage: { input_tokens: 5, output_tokens: 2 } });
    const res = await new OpenAiProvider({ responses: { create } } as never).complete({ modelId: 'gpt-6-luna', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect(res).toMatchObject({ stopReason, toolCalls: [], usage: { inputTokens: 5, outputTokens: 2 } });
  });

  it('complete: a failed response is an error, not an empty answer', async () => {
    const create = jest.fn().mockResolvedValue({ status: 'failed', error: { message: 'boom' }, output: [] });
    await expect(new OpenAiProvider({ responses: { create } } as never).complete({ modelId: 'gpt-6-luna', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal)).rejects.toThrow(/boom/);
  });

  it.each([{ status: 'failed', error: { message: 'boom' } }, { status: 'incomplete' }])('complete: an unusable response (%j) is an error that carries its usage', async (state) => {
    const create = jest.fn().mockResolvedValue({ ...state, output: [], usage: { input_tokens: 5, output_tokens: 2 } });
    const failed = new OpenAiProvider({ responses: { create } } as never).complete({ modelId: 'gpt-6-luna', messages: [], maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    await expect(failed).rejects.toMatchObject({ name: 'LlmResponseError', usage: { inputTokens: 5, outputTokens: 2 } });
  });
});

describe('OpenAiProvider with a stored history that has broken tool calls', () => {
  // OpenAI answers 400 "No tool output found for function call …" for such a history.
  const messages: LlmMessage[] = [
    { role: 'user', content: [{ kind: 'text', text: 'connect slack' }] },
    {
      role: 'assistant',
      content: [
        { kind: 'tool_use', id: 'list', name: 'list_components', input: {} },
        { kind: 'tool_use', id: 'form', name: 'request_user_input', input: {} },
      ],
    },
    { role: 'user', content: [{ kind: 'tool_result', toolUseId: 'list', content: '[]' }] },
    { role: 'user', content: [{ kind: 'text', text: 'never mind' }] },
  ];
  const repaired = [
    { role: 'user', content: 'connect slack' },
    { type: 'function_call', call_id: 'list', name: 'list_components', arguments: '{}' },
    { type: 'function_call', call_id: 'form', name: 'request_user_input', arguments: '{}' },
    { type: 'function_call_output', call_id: 'list', output: '[]' },
    { type: 'function_call_output', call_id: 'form', output: expect.stringContaining('did not complete') as unknown },
    { role: 'user', content: 'never mind' },
  ];

  it('answers every call before sending a turn', async () => {
    const create = jest.fn().mockResolvedValue(
      (async function* () {
        await Promise.resolve();
        yield { type: 'response.completed', response: {} };
      })(),
    );
    await collect(new OpenAiProvider({ responses: { create } } as never).streamTurn({ ...TURN, messages }, new AbortController().signal));
    expect((create.mock.calls as unknown as Array<[{ input: unknown }]>)[0][0].input).toEqual(repaired);
  });

  it('answers every call before a single completion', async () => {
    const create = jest.fn().mockResolvedValue({ status: 'completed', output: [] });
    await new OpenAiProvider({ responses: { create } } as never).complete({ modelId: 'gpt-6.2-sol', messages, maxOutputTokens: 100, effort: 'low' }, new AbortController().signal);
    expect((create.mock.calls as unknown as Array<[{ input: unknown }]>)[0][0].input).toEqual(repaired);
  });
});
