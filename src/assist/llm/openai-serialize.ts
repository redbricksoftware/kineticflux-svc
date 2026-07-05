import type { LlmMessage, LlmToolDef } from './types.js';

/**
 * Neutral {@link LlmMessage}[] → OpenAI Responses API `input` items. The Responses
 * API is flat: an assistant turn's text becomes an assistant message item and each
 * tool_use becomes a separate `function_call` item; a user turn's tool_results
 * become `function_call_output` items. A neutral tool_use `id` maps to the OpenAI
 * `call_id` (used to pair the later function_call_output), keeping the round-trip
 * consistent across turns.
 */
export function toResponsesInput(messages: LlmMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const toolResults = m.content.filter((b): b is Extract<typeof b, { kind: 'tool_result' }> => b.kind === 'tool_result');
      if (toolResults.length > 0) {
        for (const b of toolResults) {
          input.push({ type: 'function_call_output', call_id: b.toolUseId, output: b.content });
        }
      } else {
        const text = m.content
          .filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text')
          .map((b) => b.text)
          .join('\n');
        input.push({ role: 'user', content: text });
      }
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
  return tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parametersJsonSchema, strict: false }));
}
