/**
 * Defense-in-depth for the Anthropic Messages reconstruction.
 *
 * Anthropic's API rejects broken tool_use ↔ tool_result pairings in BOTH
 * directions with a 400 invalid_request_error:
 *
 *  1. A `tool_use` block with no corresponding `tool_result` in the
 *     immediately-following message (`tool_use ids were found without
 *     tool_result blocks ...`) — healed by {@link repairOrphanedToolUses}.
 *  2. A `tool_result` block whose `tool_use_id` has no corresponding `tool_use`
 *     block (`unexpected tool_use_id found in tool_result blocks ...`) — healed
 *     by {@link dropOrphanedToolResults}.
 *
 * When either pairing is broken in persisted history — e.g. a tool's result
 * write failed, a suspend resume never completed, or an errored suspend-persist
 * skipped the assistant-message finalize so the tool_use was never stored — the
 * conversation becomes permanently un-sendable: every subsequent turn replays
 * the same broken history and 400s.
 *
 * These passes make reconstruction degrade gracefully rather than wedging the
 * whole conversation. The root-cause writes that produce a real result are
 * unchanged — this only backstops the broken case.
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
    const covered = nextIsUserArray ? toolResultIdsOf(next.content) : [];
    const missing = toolUseIds.filter((id) => !covered.includes(id));
    if (missing.length === 0) continue;

    const synthetic = missing.map((id) => ({ type: 'tool_result', tool_use_id: id, content: SYNTHETIC_INTERRUPTED_RESULT }));

    if (nextIsUserArray) {
      // Append the missing results into the existing tool_result user turn.
      next.content = [...(next.content as unknown[]), ...synthetic];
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

/**
 * Returns a new message list with every ORPHANED `tool_result` removed — a
 * `tool_result` whose `tool_use_id` matches no `tool_use` block anywhere in the
 * list. A user message whose content becomes empty after the drop is removed
 * entirely (Anthropic 400s on an empty user content array too). Never mutates
 * the input.
 *
 * "Matches nowhere" is used deliberately (rather than "not in the previous
 * message") because `toAnthropicMessages` always emits a tool_use adjacent to
 * its results, so the only way an id is unpaired is that its tool_use was never
 * persisted at all — the true orphan. This keeps well-formed history untouched.
 */
export function dropOrphanedToolResults(messages: ReadonlyArray<AnthropicMessage>): AnthropicMessage[] {
  // Collect every tool_use id present anywhere so a result is dropped only when
  // its counterpart genuinely does not exist.
  const knownToolUseIds = new Set<string>();
  for (const m of messages) {
    for (const id of toolUseIdsOf(m.content)) knownToolUseIds.add(id);
  }

  const out: AnthropicMessage[] = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) {
      out.push({ ...m });
      continue;
    }
    const hasToolResult = m.content.some((b) => isBlock(b) && b.type === 'tool_result');
    if (!hasToolResult) {
      out.push({ ...m });
      continue;
    }
    const kept = m.content.filter((b) => !(isBlock(b) && b.type === 'tool_result' && typeof b.tool_use_id === 'string' && !knownToolUseIds.has(b.tool_use_id)));
    // Drop the whole message if nothing survives — an empty content array is
    // itself an invalid Anthropic request.
    if (kept.length === 0) continue;
    out.push({ ...m, content: kept });
  }

  return out;
}
