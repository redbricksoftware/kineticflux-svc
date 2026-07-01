import { dropOrphanedToolResults, repairOrphanedToolUses } from './anthropic-message-repair.js';

type Msg = { role: string; content: unknown };

function toolResultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b): b is { type: string; tool_use_id: string } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'tool_result').map((b) => b.tool_use_id);
}

describe('repairOrphanedToolUses', () => {
  it('leaves a well-formed tool_use → tool_result pair untouched (no duplicate result)', () => {
    const input: Msg[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'request_user_input', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] },
    ];

    const out = repairOrphanedToolUses(input);

    expect(out).toHaveLength(2);
    // exactly one tool_result for toolu_1 — no synthetic duplicate
    expect(toolResultIds(out[1].content)).toEqual(['toolu_1']);
  });

  it('synthesizes a tool_result when the next message is a plain user text turn (the wedge case)', () => {
    const input: Msg[] = [
      { role: 'user', content: 'set up my API key' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'sure' },
          { type: 'tool_use', id: 'toolu_orphan', name: 'request_user_input', input: {} },
        ],
      },
      { role: 'user', content: 'actually never mind, do something else' },
    ];

    const out = repairOrphanedToolUses(input);

    // The user turn immediately after the assistant must now carry the missing
    // tool_result, AND preserve the user's original text.
    const after = out[2];
    expect(after.role).toBe('user');
    expect(toolResultIds(after.content)).toContain('toolu_orphan');
    const texts = (after.content as Array<{ type: string; text?: string }>).filter((b) => b.type === 'text').map((b) => b.text);
    expect(texts).toContain('actually never mind, do something else');
  });

  it('appends a new user turn when the orphaned tool_use is the final message', () => {
    const input: Msg[] = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_last', name: 'foo', input: {} }] }];

    const out = repairOrphanedToolUses(input);

    expect(out).toHaveLength(2);
    expect(out[1].role).toBe('user');
    expect(toolResultIds(out[1].content)).toEqual(['toolu_last']);
  });

  it('fills only the missing tool_result when the next user turn covers some but not all tool_uses', () => {
    const input: Msg[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a', name: 'foo', input: {} },
          { type: 'tool_use', id: 'b', name: 'bar', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ra' }] },
    ];

    const out = repairOrphanedToolUses(input);

    const ids = toolResultIds(out[1].content).sort();
    expect(ids).toEqual(['a', 'b']);
  });

  it('is a no-op for conversations with no tool_use blocks', () => {
    const input: Msg[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
    ];

    const out = repairOrphanedToolUses(input);

    expect(out).toEqual(input);
  });

  it('does not mutate the input array or its message objects', () => {
    const input: Msg[] = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_x', name: 'foo', input: {} }] }];

    repairOrphanedToolUses(input);

    expect(input).toHaveLength(1);
  });
});

describe('dropOrphanedToolResults', () => {
  it('drops a tool_result whose tool_use exists nowhere and removes the emptied user turn', () => {
    // The exact wedge from flow 019f1ea7…: the assistant turn that held the
    // request_user_input tool_use was never persisted (an errored suspend-persist
    // skipped finalize), so the following form-submission tool_result is orphaned.
    const input: Msg[] = [
      { role: 'user', content: 'build me a flow' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ghost', content: '{"answer":"x"}' }] },
    ];

    const out = dropOrphanedToolResults(input);

    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ role: 'user', content: 'build me a flow' });
  });

  it('keeps a tool_result that has a matching tool_use somewhere in the list', () => {
    const input: Msg[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'foo', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] },
    ];

    const out = dropOrphanedToolResults(input);

    expect(out).toEqual(input);
  });

  it('drops only the orphaned tool_result and preserves other blocks (turn survives)', () => {
    const input: Msg[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_real', name: 'foo', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_real', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'toolu_ghost', content: 'orphan' },
        ],
      },
    ];

    const out = dropOrphanedToolResults(input);

    expect(out).toHaveLength(2);
    expect(toolResultIds(out[1].content)).toEqual(['toolu_real']);
  });

  it('is a no-op for a conversation with no tool_result blocks', () => {
    const input: Msg[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ];

    const out = dropOrphanedToolResults(input);

    expect(out).toEqual(input);
  });

  it('does not mutate the input array', () => {
    const input: Msg[] = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ghost', content: 'x' }] }];

    dropOrphanedToolResults(input);

    expect(input).toHaveLength(1);
  });
});
