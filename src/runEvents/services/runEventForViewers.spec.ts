import { runEventForViewers } from './runEventForViewers.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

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

  it.each([
    ['a database address', 'postgres://admin:hunter2-Zq@db.invalid/x', 'postgres://admin:[REDACTED]@db.invalid/x'],
    ['a key', 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc', '[REDACTED]'],
    ['a header', 'X-Api-Key: hunter2-Zq', 'X-Api-Key: [REDACTED]'],
    ['a GitHub token', 'ghp_ReaderEvent0123456789abcdefghABCDEFGH', '[REDACTED]'],
  ])('hides %s in what the model wrote, and nothing else of it (svc-1017-02)', (_, secret, shown) => {
    const text = (part: string) => `# Result\n\nI used:\n\n${part}\n\nCommit 4f2d8c1e9b7a6053d2e1f0a9b8c7d6e5f4a3b2c1, see https://docs.example.com/guide?page=2.\n\n| a | b |\n|---|---|\n結果は次のとおりです。`;
    expect(sent(event({ type: 'text-delta', text: text(secret) }))).toEqual(event({ type: 'text-delta', text: text(shown) }));
  });

  it('keeps the text around what only speaks of a password (svc-1017-02)', () => {
    const block = { type: 'text-delta', text: 'Here is the schema:\n\npassword: z.string().min(8),\n\nand MYSQL_ROOT_PASSWORD: ${DB_PASS1}. Passwort: mind.8 Zeichen.' };
    expect(sent(event(block))).toEqual(event(block));
  });

  it('reads a long answer quickly, with or without spaces', () => {
    for (const part of ['The order is on its way. ', '結果は次のとおりです。', 'const a1=b2(c3);']) {
      const text = part.repeat(64_000 / part.length);
      const started = performance.now();
      expect(sent(event({ type: 'text-delta', text }))).toEqual(event({ type: 'text-delta', text }));
      expect(performance.now() - started).toBeLessThan(300 * slowness());
    }
  });

  it('sends every other event as it was, to the byte', () => {
    for (const e of [event({ type: 'text-delta', text: 'the apiKey is needed' }), { type: 'vertex-built', runId: 'r', usage: [{ inputTokens: 5 }] }]) expect(runEventForViewers(JSON.stringify(e))).toBe(JSON.stringify(e));
  });
});
