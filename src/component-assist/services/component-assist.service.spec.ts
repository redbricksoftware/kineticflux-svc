import { NotFoundException } from '@nestjs/common';
import { ComponentAssistService } from './component-assist.service';
import { AssistStreamService } from '../../assist/services/assist-stream.service';

/**
 * Unit-level coverage for the popover dispatch loop. The Anthropic SDK boundary
 * is mocked with an async iterable that yields `content_block_start` events
 * shaped like the real SDK — same seam the flow-level Assist tests use.
 *
 * Three scenarios:
 *  1. Happy path — patch keys all match the manifest, one attempt.
 *  2. Validation retry — first attempt has unknown fields, second attempt also
 *     fails. Dispatch loop ends with an `error` event after exactly 2 calls.
 *  3. Disabled — `assistEnabled: false` short-circuits before any LLM call.
 */
function asyncIter<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

describe('ComponentAssistService', () => {
  // FlowGraph uses `nodes`/`edges` (T20 fix). Each node has `data.componentId`.
  const baseFlow = {
    id: 'flow-1',
    data: {
      nodes: [
        {
          id: 'v-1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: 'http.request', config: {} },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    basedOnTemplateId: null,
  };

  const flows = { getById: jest.fn().mockResolvedValue(baseFlow) };
  const enabledManifest = {
    componentId: 'http.request',
    displayName: 'HTTP',
    inputs: [{ name: 'url', type: 'string' }],
    outputs: [],
    assistEnabled: true,
  };
  const componentsEnabled = { listManifests: () => [enabledManifest] };
  const ai = {
    resolveForComponent: jest.fn().mockResolvedValue({
      aiSummary: null,
      aiSystemPromptNotes: null,
    }),
  };

  function fakeSink() {
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    return {
      events,
      emit: (e: { type: string; [k: string]: unknown }) => events.push(e),
      close: jest.fn(),
    };
  }

  beforeEach(() => {
    flows.getById.mockClear();
    ai.resolveForComponent.mockClear();
  });

  it('emits a valid proposal on first attempt when patch fields match manifest', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(
      stream,
      flows as never,
      componentsEnabled as never,
      ai as never,
    );

    const anth = {
      messages: {
        stream: jest.fn().mockReturnValue(
          asyncIter([
            {
              type: 'content_block_start',
              content_block: {
                type: 'tool_use',
                id: 'tu-1',
                name: 'propose_config_update',
                input: { patch: { url: 'https://x.com' }, rationale: 'docs example' },
              },
            },
          ]),
        ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set the url', sink as never);

    expect(anth.messages.stream).toHaveBeenCalledTimes(1);
    expect(sink.events.find((e) => e.type === 'tool-call')).toBeTruthy();
    const toolResult = sink.events.find((e) => e.type === 'tool-result') as
      | { result: { patch: Record<string, unknown>; rationale: string } }
      | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult!.result.patch).toEqual({ url: 'https://x.com' });
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('retries once on invalid field name and surfaces error on second failure', async () => {
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(
      stream,
      flows as never,
      componentsEnabled as never,
      ai as never,
    );

    const anth = {
      messages: {
        stream: jest
          .fn()
          .mockReturnValueOnce(
            asyncIter([
              {
                type: 'content_block_start',
                content_block: {
                  type: 'tool_use',
                  id: 'tu-1',
                  name: 'propose_config_update',
                  input: { patch: { wrongField: 'x' }, rationale: 'r' },
                },
              },
            ]),
          )
          .mockReturnValueOnce(
            asyncIter([
              {
                type: 'content_block_start',
                content_block: {
                  type: 'tool_use',
                  id: 'tu-2',
                  name: 'propose_config_update',
                  input: { patch: { stillWrong: 'y' }, rationale: 'r' },
                },
              },
            ]),
          ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'set something', sink as never);

    expect(anth.messages.stream).toHaveBeenCalledTimes(2);
    const errorEvent = sink.events.find((e) => e.type === 'error') as
      | { code: string; message: string }
      | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.code).toBe('invalid_proposal');
    expect(errorEvent!.message).toContain('Invalid field names');
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();

    // Second turn must include the previous-attempt error so the model can
    // course-correct (this is the whole point of the retry).
    const secondCallArgs = anth.messages.stream.mock.calls[1]![0] as {
      messages: Array<{ content: string }>;
    };
    expect(secondCallArgs.messages[0]!.content).toContain('Previous attempt failed');
  });

  it('surfaces error when LLM emits text only with no tool_use', async () => {
    // When the model returns text but no propose_config_update call, the
    // dispatch loop ends with proposedPatch = null and retries up to
    // MAX_VALIDATION_RETRIES times. After exhausting retries, an error event
    // is emitted (code: 'invalid_proposal').
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(
      stream,
      flows as never,
      componentsEnabled as never,
      ai as never,
    );

    const anth = {
      messages: {
        // Both attempts return text only — no tool_use block.
        stream: jest
          .fn()
          .mockReturnValue(
            asyncIter([
              {
                type: 'content_block_delta',
                delta: { type: 'text_delta', text: 'Here is my suggestion...' },
              },
            ]),
          ),
      },
    };
    svc.setAnthropicClientForTest(anth);

    const sink = fakeSink();
    await svc.stream$('org-1', 'flow-1', 'v-1', 'configure me', sink as never);

    // Both retries exhausted — should surface an error event.
    expect(anth.messages.stream).toHaveBeenCalledTimes(2);
    const errorEvent = sink.events.find((e) => e.type === 'error') as
      | { code: string; message: string }
      | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.code).toBe('invalid_proposal');
    expect(errorEvent!.message).toContain('No proposal returned');
    expect(sink.events.find((e) => e.type === 'done')).toBeTruthy();
  });

  it('rejects vertex on a component with assistEnabled: false (404)', async () => {
    const disabledManifest = { ...enabledManifest, assistEnabled: false };
    const componentsDisabled = { listManifests: () => [disabledManifest] };
    const stream = new AssistStreamService();
    const svc = new ComponentAssistService(
      stream,
      flows as never,
      componentsDisabled as never,
      ai as never,
    );

    const sink = fakeSink();
    await expect(
      svc.stream$('org-1', 'flow-1', 'v-1', 'x', sink as never),
    ).rejects.toThrow(NotFoundException);
  });
});
