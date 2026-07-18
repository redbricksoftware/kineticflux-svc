import { Logger } from '@nestjs/common';
import { OpenAiProvider } from './openai.provider.js';
import type { LlmStreamEvent } from './types.js';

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
    for await (const ev of p.streamTurn({ modelId: 'gpt-5.5', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100 }, new AbortController().signal)) {
      events.push(ev);
    }
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'tool-call', 'usage', 'stop']);
    const tc = events.find((e): e is Extract<LlmStreamEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(tc).toEqual({ type: 'tool-call', id: 'call_1', name: 'add_node', input: { x: 1 } });
    const u = events.find((e): e is Extract<LlmStreamEvent, { type: 'usage' }> => e.type === 'usage');
    expect(u?.usage).toEqual({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 0, reasoningTokens: 3 });
  });

  it('throws on a response.failed event so the caller can handle it', async () => {
    const client = fakeStreamClient([{ type: 'response.failed', response: { error: { message: 'boom' } } }]);
    const p = new OpenAiProvider(client);
    const iter = p.streamTurn({ modelId: 'gpt-5.5', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100 }, new AbortController().signal);
    await expect(
      (async () => {
        for await (const _ of iter) void _;
      })(),
    ).rejects.toThrow(/response\.failed/);
  });

  it('logs rawLen only (never content) when function_call arguments fail to parse (SVC-XUX-006)', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const secretish = '{ not json AKIAIOSFODNN7EXAMPLE';
    const client = fakeStreamClient([
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'x', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: secretish },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'x', arguments: secretish } },
    ]);
    const p = new OpenAiProvider(client);
    const events: LlmStreamEvent[] = [];
    for await (const ev of p.streamTurn({ modelId: 'gpt-5.5', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100 }, new AbortController().signal)) events.push(ev);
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
    const res = await p.complete({ modelId: 'gpt-5.5', messages: [], maxOutputTokens: 50 }, new AbortController().signal);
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
    const res = await p.complete({ modelId: 'gpt-5.5', messages: [], maxOutputTokens: 100, tools, forceToolUse: 'ANY' }, new AbortController().signal);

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
    await p.complete({ modelId: 'gpt-5.5', messages: [], maxOutputTokens: 100, tools }, new AbortController().signal);

    const call = (create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(call.tool_choice).toBeUndefined();
  });
});
