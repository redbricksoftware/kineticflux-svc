import { signHmacSha256 } from '@kineticflux/runner';
import { AdpSharedSecretStrategy } from './adpSharedSecret.strategy.js';

describe('AdpSharedSecretStrategy', () => {
  const secret = 'shared-secret';
  const body = Buffer.from(JSON.stringify({ events: [] }), 'utf8');
  const strategy = new AdpSharedSecretStrategy();

  it('accepts a Bearer token matching the shared secret', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: `Bearer ${secret}` },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a Bearer token that does not match', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: 'Bearer wrong-token' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('falls back to HMAC verification when no Authorization header', () => {
    const sig = signHmacSha256({ secret, body });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-adp-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result.ok).toBe(true);
  });

  it('rejects when neither Bearer nor signature header is present', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });
});
