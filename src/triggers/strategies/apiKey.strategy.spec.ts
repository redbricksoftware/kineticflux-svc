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

  it('rejects when the secret is empty even if the header value matches', () => {
    // Empty secrets would otherwise constant-time-compare equal to an empty
    // header, which is an auth-bypass shape. The "missing header" guard
    // handles the most common case; an empty stored secret indicates a
    // misconfigured trigger row.
    expect(
      strategy.verify({
        ...baseArgs,
        secret: '',
        headers: { 'x-api-key': '' },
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
