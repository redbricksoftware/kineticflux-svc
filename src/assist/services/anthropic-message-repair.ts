/**
 * Defense-in-depth for the Anthropic Messages reconstruction.
 *
 * Anthropic's API rejects any request where a `tool_use` block has no
 * corresponding `tool_result` block in the immediately-following message
 * (`messages.N: tool_use ids were found without tool_result blocks ...`, 400
 * invalid_request_error). When that pairing is broken in persisted history —
 * e.g. a tool's result write failed, or a suspend resume never completed — the
 * conversation becomes permanently un-sendable: every subsequent turn replays
 * the same broken history and 400s.
 *
 * This pass makes reconstruction degrade gracefully: any `tool_use` left without
 * a `tool_result` gets a synthesized placeholder result so the turn is accepted
 * and the model is told the action did not complete (it can retry or move on),
 * rather than wedging the whole conversation. The root-cause writes that produce
 * a real result are unchanged — this only backstops the broken case.
 */

const SYNTHETIC_INTERRUPTED_RESULT = '[tool call did not complete — the previous action was interrupted before returning a result]';

type AnthropicMessage = { role: string; content: unknown };

function isBlock(b: unknown): b is { type: string; [k: string]: unknown } {
  return typeof b === 'object' && b !== null && typeof (b as { type?: unknown }).type === 'string';
}

function toolUseIdsOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => isBlock(b) && b.type === 'tool_use' && typeof b.id === 'string').map((b) => (b as { id: string }).id);
}

function toolResultIdsOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => isBlock(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string').map((b) => (b as { tool_use_id: string }).tool_use_id);
}

/**
 * Returns a new message list in which every assistant `tool_use` block is paired
 * with a `tool_result` in the next user message, synthesizing placeholders for
 * any that are missing. Never mutates the input.
 */
export function repairOrphanedToolUses(messages: ReadonlyArray<AnthropicMessage>): AnthropicMessage[] {
  // Shallow-clone each message so we can reassign `.content` without touching
  // the caller's objects; content arrays are replaced (never mutated in place).
  const out: AnthropicMessage[] = messages.map((m) => ({ ...m }));

  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;

    const toolUseIds = toolUseIdsOf(m.content);
    if (toolUseIds.length === 0) continue;

    const next: AnthropicMessage | undefined = out[i + 1];
    const nextIsUserArray = next !== undefined && next.role === 'user' && Array.isArray(next.content);
    const covered = nextIsUserArray ? toolResultIdsOf(next!.content) : [];
    const missing = toolUseIds.filter((id) => !covered.includes(id));
    if (missing.length === 0) continue;

    const synthetic = missing.map((id) => ({ type: 'tool_result', tool_use_id: id, content: SYNTHETIC_INTERRUPTED_RESULT }));

    if (nextIsUserArray) {
      // Append the missing results into the existing tool_result user turn.
      next!.content = [...(next!.content as unknown[]), ...synthetic];
    } else if (next !== undefined && next.role === 'user' && typeof next.content === 'string') {
      // A tool_use directly followed by a plain-text user turn is itself invalid;
      // fold the text into a content array, tool_results first.
      next.content = [...synthetic, { type: 'text', text: next.content }];
    } else {
      // Next turn is an assistant message, a non-string/non-array user turn, or
      // there is no next turn: insert a standalone tool_result user turn.
      out.splice(i + 1, 0, { role: 'user', content: synthetic });
    }
  }

  return out;
}
