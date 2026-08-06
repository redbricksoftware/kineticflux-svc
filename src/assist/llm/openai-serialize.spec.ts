import { toResponsesInput, toResponsesTools } from './openai-serialize.js';
import type { LlmMessage } from './types.js';

describe('toResponsesInput', () => {
  it('flattens neutral messages into Responses input items', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: [{ kind: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { kind: 'text', text: 'ok' },
          { kind: 'tool_use', id: 'call_1', name: 'add_node', input: { x: 1 } },
        ],
      },
      { role: 'user', content: [{ kind: 'tool_result', toolUseId: 'call_1', content: '{"ok":true}' }] },
    ];
    expect(toResponsesInput(messages)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
      { type: 'function_call', call_id: 'call_1', name: 'add_node', arguments: '{"x":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
    ]);
  });

  // SVC-BUG-174: OpenAI's function_call_output has no native error field (Anthropic's tool_result
  // maps is_error:true). Wrap a FAILED result in an explicit envelope so the model recognizes the
  // failure and retries, instead of narrating success.
  it('SVC-BUG-174: wraps a FAILED tool result in an is_error envelope (embedding the parsed result)', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: [{ kind: 'tool_result', toolUseId: 'call_1', content: '{"error":{"code":"tool_error","message":"boom"}}', isError: true }] }];
    const out = toResponsesInput(messages) as Array<{ type: string; call_id: string; output: string }>;
    expect(out[0].type).toBe('function_call_output');
    const parsed = JSON.parse(out[0].output) as { is_error: boolean; result: unknown };
    expect(parsed.is_error).toBe(true);
    expect(parsed.result).toEqual({ error: { code: 'tool_error', message: 'boom' } });
  });

  it('SVC-BUG-174: a successful tool result passes through unchanged (backward-compatible)', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: [{ kind: 'tool_result', toolUseId: 'call_1', content: '{"ok":true}' }] }];
    const out = toResponsesInput(messages) as Array<{ output: string }>;
    expect(out[0].output).toBe('{"ok":true}');
  });

  // FLOWIO-TYPES-FU (e): a confirm-resume repair note rides alongside its
  // tool_result in the SAME neutral user message. The two branches used to be
  // mutually exclusive (tool_result present → text silently dropped) — that
  // would have made the repair note invisible to an OpenAI-backed turn.
  it('FLOWIO-TYPES-FU (e): emits BOTH a function_call_output and a separate text item when a user message carries a tool_result and a text block together', () => {
    const messages: LlmMessage[] = [
      {
        role: 'user',
        content: [
          { kind: 'tool_result', toolUseId: 'call_1', content: '{"ok":true}' },
          { kind: 'text', text: 'System note: fix this.' },
        ],
      },
    ];
    expect(toResponsesInput(messages)).toEqual([
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
      { role: 'user', content: 'System note: fix this.' },
    ]);
  });
});

describe('toResponsesTools', () => {
  it('maps neutral tool defs to flat function tools', () => {
    expect(toResponsesTools([{ name: 'add_node', description: 'd', parametersJsonSchema: { type: 'object' } }])).toEqual([{ type: 'function', name: 'add_node', description: 'd', parameters: { type: 'object' }, strict: false }]);
  });
});
