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
});

describe('toResponsesTools', () => {
  it('maps neutral tool defs to flat function tools', () => {
    expect(toResponsesTools([{ name: 'add_node', description: 'd', parametersJsonSchema: { type: 'object' } }])).toEqual([{ type: 'function', name: 'add_node', description: 'd', parameters: { type: 'object' }, strict: false }]);
  });
});
