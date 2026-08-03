import { ApiKeyStrategy } from './apiKey.strategy.js';

describe('ApiKeyStrategy', () => {
  const strategy = new ApiKeyStrategy();
  const baseArgs = {
    secret: 'secret-value',
    rawBody: Buffer.from(''),
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'X-Api-Key',
  };

  it('accepts when the configured header matches the secret', () => {
    expect(
      strategy.verify({
        ...baseArgs,
        headers: { 'x-api-key': 'secret-value' },
      }),
    ).toEqual({ ok: true });
  });

  it('rejects when the header value differs', () => {
    expect(
      strategy.verify({
        ...baseArgs,
        headers: { 'x-api-key': 'wrong-value' },
      }),
    ).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the header is missing', () => {
    expect(strategy.verify({ ...baseArgs, headers: {} })).toEqual({
      ok: false,
      reason: 'SIGNATURE_INVALID',
    });
  });

  // ── Empty-secret structural guard (INFO-1) ──────────────────────────────

  it('rejects when the secret is empty even if the header value matches', () => {
    // `!presented` already covers an empty header value; this pins that the
    // empty STORED secret is itself rejected.
    expect(
      strategy.verify({
        ...baseArgs,
        secret: '',
        headers: { 'x-api-key': '' },
      }),
    ).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a whitespace-only secret matched by a whitespace-only header', () => {
    // The load-bearing case the old test missed: ' ' is truthy, so `!presented`
    // does NOT fire, and `constantTimeStringEqual(' ', ' ')` is TRUE. Pre-guard
    // this returned {ok:true} — a misconfigured trigger row authenticating an
    // attacker who sends a single space.
    expect(
      strategy.verify({
        ...baseArgs,
        secret: ' ',
        headers: { 'x-api-key': ' ' },
      }),
    ).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('honors a custom signatureHeader name', () => {
    expect(
      strategy.verify({
        ...baseArgs,
        signatureHeader: 'X-Custom-Key',
        headers: { 'x-custom-key': 'secret-value' },
      }),
    ).toEqual({ ok: true });
  });
});
