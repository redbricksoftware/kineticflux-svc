import { runEventForViewers } from './runEventForViewers.js';

const event = (block: object) => ({ type: 'vertex-content-block', category: 'content', runId: 'r', vertexId: 'v', ts: 't', block });
const sent = (e: object) => JSON.parse(runEventForViewers(JSON.stringify(e))) as unknown;

describe('runEventForViewers', () => {
  it('hides a credential in what a tool received and gave', () => {
    expect(sent(event({ type: 'tool-use', toolCallId: 'c', toolName: 't', toolInput: { apiKey: 'hunter2', city: 'Bern' } }))).toEqual(event({ type: 'tool-use', toolCallId: 'c', toolName: 't', toolInput: { apiKey: '[REDACTED]', city: 'Bern' } }));
    expect(sent(event({ type: 'tool-result', toolCallId: 'c', output: { access_token: 'abc' }, durationMs: 4 }))).toEqual(event({ type: 'tool-result', toolCallId: 'c', output: { access_token: '[REDACTED]' }, durationMs: 4 }));
  });

  it('sends every other event as it was, to the byte', () => {
    for (const e of [event({ type: 'text-delta', text: 'the apiKey is needed' }), { type: 'vertex-built', runId: 'r', usage: [{ inputTokens: 5 }] }]) expect(runEventForViewers(JSON.stringify(e))).toBe(JSON.stringify(e));
  });
});
