import { createHmac } from 'node:crypto';
import { verifyZendeskWebhook } from './zendesk-webhook-verifier.js';

describe('verifyZendeskWebhook', () => {
  const secret = 'ssec-test-secret-32-bytes-aaaaaa';
  const body = '{"event":"x"}';
  const ts = '2026-05-22T12:00:00Z';
  const sigFor = (t: string, b: string) => createHmac('sha256', secret).update(`${t}:${b}`).digest('base64');

  it('accepts valid signature', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: sigFor(ts, body),
        signingSecret: secret,
        now: new Date(ts),
      }),
    ).toBe(true);
  });

  it('rejects one-byte tampered body', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body + 'X',
        timestamp: ts,
        signature: sigFor(ts, body),
        signingSecret: secret,
        now: new Date(ts),
      }),
    ).toBe(false);
  });

  it('rejects one-byte tampered signature', () => {
    const sig = sigFor(ts, body);
    const tampered = sig.slice(0, -2) + 'AA';
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: tampered,
        signingSecret: secret,
        now: new Date(ts),
      }),
    ).toBe(false);
  });

  it('rejects expired timestamp (90s old)', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: sigFor(ts, body),
        signingSecret: secret,
        now: new Date('2026-05-22T12:01:30Z'),
      }),
    ).toBe(false);
  });

  it('rejects future timestamp (90s ahead)', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: sigFor(ts, body),
        signingSecret: secret,
        now: new Date('2026-05-22T11:58:30Z'),
      }),
    ).toBe(false);
  });

  it('accepts timestamp 30s old (within window)', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: sigFor(ts, body),
        signingSecret: secret,
        now: new Date('2026-05-22T12:00:30Z'),
      }),
    ).toBe(true);
  });

  it('rejects wrong-secret signature', () => {
    const wrongSig = createHmac('sha256', 'different').update(`${ts}:${body}`).digest('base64');
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: ts,
        signature: wrongSig,
        signingSecret: secret,
        now: new Date(ts),
      }),
    ).toBe(false);
  });

  it('rejects malformed (non-ISO) timestamp', () => {
    expect(
      verifyZendeskWebhook({
        rawBody: body,
        timestamp: 'not-a-date',
        signature: sigFor('not-a-date', body),
        signingSecret: secret,
        now: new Date(ts),
      }),
    ).toBe(false);
  });
});
