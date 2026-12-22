import { isToolUseBlock, type LlmBlock, type LlmMessage } from './types.js';

type ToolResult = Extract<LlmBlock, { kind: 'tool_result' }>;

const SYNTHETIC_INTERRUPTED_RESULT = '[tool call did not complete — the previous action was interrupted before returning a result]';

/**
 * Returns the conversation with every tool call answered exactly once, in the
 * message directly after it. Never mutates its input.
 *
 * Both vendors reject anything else with a 400, and because the whole history is
 * sent on every turn, one broken pair makes the conversation unusable for good.
 * Stored history does contain broken pairs:
 *
 *  - A call without a result: a form the user never submitted, the calls after a
 *    form in the same response, a lost write. It gets a placeholder result.
 *  - Results of one response spread over two messages: a tool that ran at once
 *    and a form that was answered later. They become one message, results first.
 *  - A result that does not follow its call: a form submitted after the
 *    conversation had moved on, or one whose call was never stored. The model is
 *    told as plain text, so the answer is not lost.
 *
 * It reads the calls from `content`, so a message with a `replay` must list the
 * same calls there.
 */
export function pairToolCalls(messages: readonly LlmMessage[]): LlmMessage[] {
  const answered = new Set<string>();
  const out: LlmMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const calls = message.role === 'assistant' ? message.content.filter(isToolUseBlock) : [];
    if (calls.length === 0) {
      const content = message.role === 'user' ? resultsAsText(message.content, answered) : message.content;
      if (content.length > 0 || message.content.length === 0) out.push({ ...message, content });
      continue;
    }

    out.push(message);
    const following: LlmBlock[] = [];
    while (messages[i + 1]?.role === 'user') following.push(...messages[++i].content);

    const results = new Map<string, ToolResult>();
    for (const b of following) {
      if (b.kind === 'tool_result' && calls.some((c) => c.id === b.toolUseId) && !results.has(b.toolUseId)) results.set(b.toolUseId, b);
    }
    for (const id of results.keys()) answered.add(id);
    out.push({
      role: 'user',
      content: [...calls.map((c): LlmBlock => results.get(c.id) ?? { kind: 'tool_result', toolUseId: c.id, content: SYNTHETIC_INTERRUPTED_RESULT }), ...resultsAsText(following, answered)],
    });
  }
  return out;
}

/** The blocks without tool results: one for an answered call is dropped, any other becomes text. */
function resultsAsText(content: LlmBlock[], answered: ReadonlySet<string>): LlmBlock[] {
  return content.flatMap((b): LlmBlock[] => {
    if (b.kind !== 'tool_result') return [b];
    return answered.has(b.toolUseId) ? [] : [{ kind: 'text', text: `Result of an earlier tool call, received late: ${b.content}` }];
  });
}
