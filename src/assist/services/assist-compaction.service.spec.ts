import { AssistCompactionService, serializeForSummary, COMPACT_TRIGGER } from './assist-compaction.service.js';
import { AnthropicProvider } from '../llm/anthropic.provider.js';
import { AssistMessageRoleENUM } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';
import type { AssistConversation } from '../entities/assist-conversation.entity.js';

const U = AssistMessageRoleENUM.USER;
const A = AssistMessageRoleENUM.ASSISTANT;
const ORG = '00000000-0000-0000-0000-0000000000aa';
const FLOW = '00000000-0000-0000-0000-0000000000bb';
const CONV = '00000000-0000-0000-0000-0000000000cc';

const textMsg = (id: string, role: AssistMessageRoleENUM, text: string): AssistMessage => ({ id, role, blocks: [{ kind: 'text', text }] }) as unknown as AssistMessage;

/** The four-counter no-spend shape every non-summarizing return uses. */
const ZERO = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

// 32 alternating U/A rows → a USER row sits at every even index (so the boundary at i=16 is a USER row).
function gen(n: number): AssistMessage[] {
  return Array.from({ length: n }, (_, i) => textMsg(`m${i}`, i % 2 === 0 ? U : A, `t${i}`));
}

function build(convPatch: Partial<AssistConversation> = {}, createImpl?: () => Promise<unknown>) {
  const conv = { id: CONV, organizationId: ORG, flowId: FLOW, summary: null, summarizedThroughMessageId: null, ...convPatch } as AssistConversation;
  const convRepo = { update: jest.fn(() => Promise.resolve(undefined)) };
  const create = jest.fn(createImpl ?? (() => Promise.resolve({ content: [{ type: 'text', text: 'NEW SUMMARY' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } })));
  // Wrap the fake Anthropic client in a real AnthropicProvider — maybeCompact now
  // takes an LlmProvider and calls provider.complete() (which calls messages.create).
  const client = new AnthropicProvider({ messages: { create } } as never);
  const svc = new AssistCompactionService(convRepo as never);
  return { svc, conv, convRepo, create, client };
}

describe('AssistCompactionService.maybeCompact', () => {
  it('is a no-op below the trigger (returns existing summary + window, zero usage, no LLM call)', async () => {
    const h = build({ summary: 'OLD' });
    const window = gen(10);
    const r = await h.svc.maybeCompact(h.conv, window, h.client, 'model-x', ORG, FLOW);
    expect(r).toEqual({ summary: 'OLD', verbatimMessages: window, summaryUsage: ZERO });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.convRepo.update).not.toHaveBeenCalled();
  });

  it('compacts above the trigger: summarizes, persists pointer, returns kept window + usage', async () => {
    const h = build();
    const window = gen(32); // toFold = m0..m15, kept = m16..m31
    const r = await h.svc.maybeCompact(h.conv, window, h.client, 'model-x', ORG, FLOW);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(r.summary).toBe('NEW SUMMARY');
    expect(r.verbatimMessages.map((m) => m.id)).toEqual(window.slice(16).map((m) => m.id));
    expect(r.summaryUsage).toEqual({ inputTokens: 100, outputTokens: 20, cacheCreationTokens: 0, cacheReadTokens: 0 });
    expect(h.convRepo.update).toHaveBeenCalledWith({ id: CONV, organizationId: ORG }, expect.objectContaining({ summary: 'NEW SUMMARY', summarizedThroughMessageId: 'm15' }));
  });

  // The summary call is folded into the turn's totals and metered on token-svc
  // as part of the turn. Dropping the cache counters here under-reports the
  // turn's spend — cache-read tokens are the cheap-but-not-free majority of a
  // long conversation's summarizer input, and cache WRITES cost a premium.
  it('propagates the summary call cache counters, not just input/output', async () => {
    const h = build(undefined, () =>
      Promise.resolve({
        content: [{ type: 'text', text: 'NEW SUMMARY' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 7, cache_read_input_tokens: 4096 },
      }),
    );
    const r = await h.svc.maybeCompact(h.conv, gen(32), h.client, 'model-x', ORG, FLOW);
    expect(r.summaryUsage).toEqual({ inputTokens: 100, outputTokens: 20, cacheCreationTokens: 7, cacheReadTokens: 4096 });
  });

  // A cut-off, refused or empty summary must not replace the good one, and the
  // pointer must not move past rows that no summary covers. The tokens were spent.
  it.each([
    ['max_tokens', 'Half a summ'],
    ['refusal', ''],
    ['end_turn', '   '],
  ])('keeps the prior summary but reports the spend when the summary ends with %s and text "%s"', async (stop_reason, text) => {
    const h = build({ summary: 'OLD' }, () => Promise.resolve({ content: [{ type: 'text', text }], stop_reason, usage: { input_tokens: 100, output_tokens: 20 } }));
    const r = await h.svc.maybeCompact(h.conv, gen(32), h.client, 'model-x', ORG, FLOW);
    expect(r.summary).toBe('OLD');
    expect(h.convRepo.update).not.toHaveBeenCalled();
    expect(r.summaryUsage).toMatchObject({ inputTokens: 100, outputTokens: 20 });
  });

  it('asks for low effort and leaves room for reasoning beside the summary', async () => {
    const h = build();
    await h.svc.maybeCompact(h.conv, gen(32), h.client, 'model-x', ORG, FLOW);
    expect((h.create.mock.calls as unknown as unknown[][])[0][0]).toMatchObject({ output_config: { effort: 'low' }, max_tokens: 8192 });
  });

  it('folds the prior summary into the summarizer input', async () => {
    const h = build({ summary: 'PRIOR-XYZ' });
    await h.svc.maybeCompact(h.conv, gen(32), h.client, 'model-x', ORG, FLOW);
    const calls = h.create.mock.calls as unknown as Array<[{ messages: Array<{ content: string }> }]>;
    const body = calls[0][0];
    expect(body.messages[0]?.content).toContain('PRIOR-XYZ');
  });

  it('fail-safe on summarizer throw: prior summary + tool-pair-safe kept window, no persist, no throw', async () => {
    const h = build({ summary: 'OLD' });
    h.create.mockRejectedValueOnce(new Error('LLM down'));
    const window = gen(32);
    const r = await h.svc.maybeCompact(h.conv, window, h.client, 'model-x', ORG, FLOW);
    expect(r.summary).toBe('OLD');
    expect(r.verbatimMessages.map((m) => m.id)).toEqual(window.slice(16).map((m) => m.id));
    expect(r.summaryUsage).toEqual(ZERO);
    expect(h.convRepo.update).not.toHaveBeenCalled();
  });

  it('reports the usage of a summary it could not use or could not save', async () => {
    const spent = { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 0, cacheReadTokens: 0 };
    const unusable = build({}, () => Promise.resolve({ content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 20 } }));
    expect((await unusable.svc.maybeCompact(unusable.conv, gen(32), unusable.client, 'model-x', ORG, FLOW)).summaryUsage).toEqual(spent);

    const unsaved = build();
    unsaved.convRepo.update.mockRejectedValueOnce(new Error('db down'));
    expect((await unsaved.svc.maybeCompact(unsaved.conv, gen(32), unsaved.client, 'model-x', ORG, FLOW)).summaryUsage).toEqual(spent);
  });

  it('resolves the verbatim window from the summary pointer', async () => {
    const h = build({ summary: 'OLD', summarizedThroughMessageId: 'm1' });
    const window = gen(34); // after m1 → m2..m33 = 32 rows ≥ trigger
    const r = await h.svc.maybeCompact(h.conv, window, h.client, 'model-x', ORG, FLOW);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(r.verbatimMessages[0].id).not.toBe('m0');
  });
});

describe('serializeForSummary', () => {
  it('renders role-tagged text and one-line tool shapes, skipping error blocks', () => {
    const rows = [
      { id: 'a', role: U, blocks: [{ kind: 'text', text: 'hello' }] },
      {
        id: 'b',
        role: A,
        blocks: [
          { kind: 'tool-call', callId: 'c1', toolName: 'add_node', args: { x: 1 } },
          { kind: 'tool-result', callId: 'c1', result: { ok: true } },
        ],
      },
      { id: 'c', role: A, blocks: [{ kind: 'error', message: 'boom' }] },
    ] as unknown as AssistMessage[];
    const out = serializeForSummary(rows);
    expect(out).toContain('hello');
    expect(out).toContain('add_node');
    expect(out).not.toContain('boom');
  });

  it('keeps what the user answered, beside the question, without secrets (svc-011-06)', () => {
    const rows = [
      { id: 'b', role: A, blocks: [{ kind: 'tool-call', callId: 'c1', toolName: 'request_user_input', args: { title: 'Which region?' } }] },
      { id: 'c', role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'form-submission', callId: 'c1', values: { region: 'EMEA only', note: 'sk-ant-api03-MadeUpForThisTest00000' } }] },
      { id: 'd', role: AssistMessageRoleENUM.TOOL, blocks: [{ kind: 'form-submission', callId: 'c2', values: { __confirmation: true, confirmed: false } }] },
    ] as unknown as AssistMessage[];
    const out = serializeForSummary(rows);
    expect(out).toMatch(/request_user_input c1\(.*Which region.*\nuser answered c1: .*EMEA only/);
    expect(out).toContain('user answered c2: no');
    expect(out).not.toContain('MadeUpForThisTest');
  });

  // Round-4 Task 1 (forensics finding A): the compaction fold is a SECOND
  // redactSecretsDeep call site over already-persisted tool-result blocks
  // (svc-04-F5 defense-in-depth). It must honor the same
  // REDACTION_EXEMPT_TOOL_RESULTS exemption as the primary dispatch-time
  // redaction, or a get_credential_schema result that survived persistence
  // unredacted gets re-redacted the moment the conversation compacts.
  it('does NOT re-redact a get_credential_schema tool-result (looked up via the sibling tool-call block)', () => {
    const rows = [
      {
        id: 'b',
        role: A,
        blocks: [
          { kind: 'tool-call', callId: 'c1', toolName: 'get_credential_schema', args: { vendor: 'generic_http' } },
          { kind: 'tool-result', callId: 'c1', result: { fields: [{ key: 'authType', displayName: 'Auth Type' }] } },
        ],
      },
    ] as unknown as AssistMessage[];
    const out = serializeForSummary(rows);
    expect(out).toContain('authType');
    expect(out).not.toContain('[REDACTED]');
  });

  it('CONTROL: a non-exempt tool-result with a `key` property still redacts on fold', () => {
    const rows = [
      {
        id: 'b',
        role: A,
        blocks: [
          { kind: 'tool-call', callId: 'c1', toolName: 'create_connector_instance', args: {} },
          { kind: 'tool-result', callId: 'c1', result: { key: 'sk-ant-api03-MadeUpForThisTest00000' } },
        ],
      },
    ] as unknown as AssistMessage[];
    const out = serializeForSummary(rows);
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('sk-ant-api03-MadeUpForThisTest00000');
  });
});

// Export to silence unused-import warning on COMPACT_TRIGGER if not used in tests
void COMPACT_TRIGGER;
