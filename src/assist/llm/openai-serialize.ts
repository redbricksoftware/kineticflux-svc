import type { LlmMessage, LlmToolDef } from './types.js';

/**
 * SVC-BUG-174: OpenAI's Responses `function_call_output` has NO native error field (Anthropic's
 * `tool_result` carries `is_error: true`). Without a marker the project-wide "failure is the
 * isError flag" contract is invisible to OpenAI models — they narrate success / never retry.
 * Wrap a FAILED tool result in an explicit `{ is_error: true, result }` envelope so the model
 * recognizes the failure. The result is embedded parsed when it is JSON (the dispatcher already
 * JSON-stringifies tool results / the `{ error: { code, message } }` failure envelope) so the
 * output isn't double-encoded; a non-JSON string is embedded verbatim. Successful results pass
 * through unchanged (backward-compatible with what the model already expects).
 */
function encodeFunctionCallOutput(content: string, isError: boolean | undefined): string {
  if (!isError) return content;
  let result: unknown = content;
  try {
    result = JSON.parse(content);
  } catch {
    // keep the raw string
  }
  return JSON.stringify({ is_error: true, result });
}

/**
 * Neutral {@link LlmMessage}[] → OpenAI Responses API `input` items. The Responses
 * API is flat: an assistant turn's text becomes an assistant message item and each
 * tool_use becomes a separate `function_call` item; a user turn's tool_results
 * become `function_call_output` items. A neutral tool_use `id` maps to the OpenAI
 * `call_id` (used to pair the later function_call_output), keeping the round-trip
 * consistent across turns. A user message can carry BOTH tool_result and text
 * blocks (FLOWIO-TYPES-FU (e): a repair note riding alongside a confirm-resume
 * tool_result) — the flat item list makes this trivial: emit the
 * function_call_output item(s) first, then a separate text item, rather than
 * treating the two as mutually exclusive.
 */
export function toResponsesInput(messages: LlmMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const toolResults = m.content.filter((b): b is Extract<typeof b, { kind: 'tool_result' }> => b.kind === 'tool_result');
      for (const b of toolResults) {
        input.push({ type: 'function_call_output', call_id: b.toolUseId, output: encodeFunctionCallOutput(b.content, b.isError) });
      }
      const text = m.content
        .filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('\n');
      if (text) input.push({ role: 'user', content: text });
      continue;
    }
    // Same-turn replay: the vendor's own output items, reasoning included.
    if (m.replay?.vendor === 'openai') {
      input.push(...m.replay.items);
      continue;
    }
    // assistant: emit the text as a message item (when present), then each tool_use
    // as a function_call item.
    const text = m.content
      .filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text')
      .map((b) => b.text)
      .join('\n');
    if (text) input.push({ role: 'assistant', content: text });
    for (const b of m.content) {
      if (b.kind === 'tool_use') {
        input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) });
      }
    }
  }
  return input;
}

/** Neutral tool defs → Responses function tools (flat: name/parameters at top level). */
export function toResponsesTools(tools: LlmToolDef[]): unknown[] {
  return tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parametersJsonSchema, strict: t.strict === true }));
}
