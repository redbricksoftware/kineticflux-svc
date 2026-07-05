import { isToolUseBlock, type LlmBlock } from './types.js';

describe('LlmBlock guards', () => {
  it('isToolUseBlock narrows tool_use blocks', () => {
    const tu: LlmBlock = { kind: 'tool_use', id: 't1', name: 'add_node', input: { a: 1 } };
    const txt: LlmBlock = { kind: 'text', text: 'hi' };
    expect(isToolUseBlock(tu)).toBe(true);
    expect(isToolUseBlock(txt)).toBe(false);
  });
});
