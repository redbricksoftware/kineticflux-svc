import { runEventForViewers } from './runEventForViewers.js';

const event = (block: object) => ({ type: 'vertex-content-block', category: 'content', runId: 'r', vertexId: 'v', ts: 't', block });
const sent = (e: object) => JSON.parse(runEventForViewers(JSON.stringify(e))) as unknown;

describe('runEventForViewers', () => {
  it('hides a credential in what a tool received and gave', () => {
    expect(sent(event({ type: 'tool-use', toolCallId: 'c', toolName: 't', toolInput: { apiKey: 'hunter2', city: 'Bern' } }))).toEqual(event({ type: 'tool-use', toolCallId: 'c', toolName: 't', toolInput: { apiKey: '[REDACTED]', city: 'Bern' } }));
    expect(sent(event({ type: 'tool-result', toolCallId: 'c', output: { access_token: 'abc' }, durationMs: 4 }))).toEqual(event({ type: 'tool-result', toolCallId: 'c', output: { access_token: '[REDACTED]' }, durationMs: 4 }));
  });

  it('hides one in what a step said, and keeps the rest of it (svc-955-03)', () => {
    const key = 'ghp_ReaderEvent0123456789abcdefghABCDEFGH';
    const error = { errorType: 'Error', code: null, message: `refused: ${key}`, retryable: false, userMessage: 'X-Api-Key: hunter2 is wrong' };
    const hidden = { ...error, message: 'refused: [REDACTED]', userMessage: 'X-Api-Key: [REDACTED]' };
    for (const type of ['vertex-failed', 'vertex-failed-handled', 'vertex-retrying']) expect(sent({ type, runId: 'r', error })).toEqual({ type, runId: 'r', error: hidden });
    expect(sent({ type: 'log', level: 'info', message: 'sent {"apiKey":"hunter2","n":1}', meta: { apiKey: 'hunter2', city: 'Bern', body: '{"token":"hunter2"}' }, ts: 1 })).toEqual({
      type: 'log',
      level: 'info',
      message: 'sent {"apiKey":"[REDACTED]","n":1}',
      meta: { apiKey: '[REDACTED]', city: 'Bern', body: '{"token":"[REDACTED]"}' },
      ts: 1,
    });
    expect(sent(event({ type: 'error', reason: 'unknown', message: 'token=hunter2 is wrong' }))).toEqual(event({ type: 'error', reason: 'unknown', message: 'token=[REDACTED] is wrong' }));
  });

  it('sends every other event as it was, to the byte', () => {
    for (const e of [event({ type: 'text-delta', text: 'the apiKey is needed' }), { type: 'vertex-built', runId: 'r', usage: [{ inputTokens: 5 }] }]) expect(runEventForViewers(JSON.stringify(e))).toBe(JSON.stringify(e));
  });
});
