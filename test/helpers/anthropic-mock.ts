/**
 * Test seam for the Anthropic SDK boundary used by AssistService.
 *
 * Real `Anthropic.messages.stream()` returns an async iterable of SDK events.
 * AssistService consumes only three event shapes from that stream:
 *   - `content_block_delta` with `delta.type === 'text_delta'` (token streaming)
 *   - `content_block_start` with `content_block.type === 'tool_use'` (tool calls)
 *   - `message_delta` carrying `stop_reason` and `usage: { input_tokens, output_tokens }`
 *
 * This fake implements the same shape with deterministic scripts queued by the
 * test. `messages.stream` is a `jest.fn` so tests can introspect call args (we
 * use this to assert that secret plaintext never appears in any LLM payload).
 */
type Step = { type: string; [k: string]: unknown };

export class FakeAnthropic {
  private scripts: Step[][] = [];

  // Wrap stream in jest.fn so `mock.calls` is available for assertions.
  // Returns an async iterable (the Anthropic SDK stream contract) backed by a
  // synchronous script array — no awaits needed, so expose it via an explicit
  // async iterator rather than an `async function*` (which would trip
  // require-await with a no-await body).
  messages = {
    stream: jest.fn((..._args: unknown[]): AsyncIterable<Step> => {
      const next = this.scripts.shift() ?? [];
      return {
        [Symbol.asyncIterator](): AsyncIterator<Step> {
          const inner = next[Symbol.iterator]();
          return {
            next(): Promise<IteratorResult<Step>> {
              return Promise.resolve(inner.next());
            },
          };
        },
      };
    }),
  };

  /** Queue one or more script arrays. Each array is the events yielded by ONE stream() call. */
  enqueue(...scripts: Step[][]): void {
    this.scripts.push(...scripts);
  }

  /** Reset queued scripts and call history. */
  reset(): void {
    this.scripts = [];
    this.messages.stream.mockClear();
  }
}

/** Step builder: a single text-delta token. */
export const textDelta = (text: string): Step => ({
  type: 'content_block_delta',
  delta: { type: 'text_delta', text },
});

/** Step builder: a single tool_use content block start. */
export const toolUse = (id: string, name: string, input: unknown): Step => ({
  type: 'content_block_start',
  content_block: { type: 'tool_use', id, name, input },
});

/** Step builder: terminal message_delta: how the message ended, with token usage. */
export const stop = (it = 100, ot = 10): Step => ({
  type: 'message_delta',
  delta: { stop_reason: 'end_turn' },
  usage: { input_tokens: it, output_tokens: ot },
});
