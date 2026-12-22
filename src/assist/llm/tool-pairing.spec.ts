import { pairToolCalls } from './tool-pairing.js';
import type { LlmBlock, LlmMessage } from './types.js';

const text = (t: string): LlmBlock => ({ kind: 'text', text: t });
const call = (id: string): LlmBlock => ({ kind: 'tool_use', id, name: 'foo', input: {} });
const result = (toolUseId: string, content = `result ${toolUseId}`): LlmBlock => ({ kind: 'tool_result', toolUseId, content });
const user = (...content: LlmBlock[]): LlmMessage => ({ role: 'user', content });
const assistant = (...content: LlmBlock[]): LlmMessage => ({ role: 'assistant', content });
const placeholder = (id: string): LlmBlock => result(id, '[tool call did not complete — the previous action was interrupted before returning a result]');

describe('pairToolCalls', () => {
  it('leaves a well-formed conversation untouched', () => {
    const input = [user(text('hi')), assistant(text('ok'), call('a'), call('b')), user(result('a'), result('b')), assistant(text('done')), user(text('thanks'))];
    expect(pairToolCalls(input)).toEqual(input);
  });

  it('answers a call that was never answered, before the text the user typed instead (the wedge case)', () => {
    const input = [user(text('set up my API key')), assistant(text('sure'), call('form')), user(text('actually never mind, do something else'))];
    expect(pairToolCalls(input)).toEqual([input[0], input[1], user(placeholder('form'), text('actually never mind, do something else'))]);
  });

  it('answers an open call at the end of the conversation', () => {
    const input = [assistant(call('last'))];
    expect(pairToolCalls(input)).toEqual([assistant(call('last')), user(placeholder('last'))]);
  });

  it('answers an open call that is followed by another assistant message', () => {
    expect(pairToolCalls([assistant(call('a')), assistant(text('next'))])).toEqual([assistant(call('a')), user(placeholder('a')), assistant(text('next'))]);
  });

  it('adds only the missing results, in the order of the calls', () => {
    expect(pairToolCalls([assistant(call('a'), call('b'), call('c')), user(result('b'))])[1]).toEqual(user(placeholder('a'), result('b'), placeholder('c')));
  });

  // flow 019f1ef6…: the model called a tool that ran at once AND a form in one
  // response, so their results are stored in two consecutive user messages.
  it('joins the results of one response that arrived in two messages, keeping the real ones', () => {
    const input = [assistant(call('setfield'), call('form')), user(result('setfield')), user(result('form', '{"sftp_conn":"secretref://…"}'))];
    expect(pairToolCalls(input)).toEqual([input[0], user(result('setfield'), result('form', '{"sftp_conn":"secretref://…"}'))]);
  });

  it('puts results before text when they share a message', () => {
    expect(pairToolCalls([assistant(call('a')), user(text('note'), result('a'))])[1]).toEqual(user(result('a'), text('note')));
  });

  it('tells the model as text about a form that was submitted after the conversation had moved on', () => {
    const input = [assistant(call('form')), user(text('something else first')), assistant(text('sure')), user(result('form', '{"answer":"x"}'))];
    const out = pairToolCalls(input);
    expect(out[1]).toEqual(user(placeholder('form'), text('something else first')));
    expect(out[3]).toEqual(user(text(expect.stringContaining('{"answer":"x"}') as unknown as string)));
  });

  // flow 019f1ea7…: the assistant message that held the call was never stored.
  it('tells the model as text about a result whose call does not exist', () => {
    const out = pairToolCalls([user(text('build me a flow')), user(result('ghost', '{"answer":"x"}'))]);
    expect(out).toEqual([user(text('build me a flow')), user(text(expect.stringContaining('{"answer":"x"}') as unknown as string))]);
  });

  it('drops a second result for the same call, wherever it is', () => {
    const input = [assistant(call('a')), user(result('a', 'first'), result('a', 'second')), assistant(text('ok')), user(result('a', 'third')), user(text('go on'))];
    expect(pairToolCalls(input)).toEqual([assistant(call('a')), user(result('a', 'first')), assistant(text('ok')), user(text('go on'))]);
  });

  it('keeps the replay of an assistant message', () => {
    const replay = { vendor: 'openai' as const, items: [{ type: 'function_call', call_id: 'a' }] };
    expect(pairToolCalls([{ ...assistant(call('a')), replay }])[0].replay).toBe(replay);
  });

  it('does not mutate its input', () => {
    const input = [assistant(call('a'), call('b')), user(result('b')), user(text('x'), result('ghost'))];
    const before = structuredClone(input);
    pairToolCalls(input);
    expect(input).toEqual(before);
  });
});
