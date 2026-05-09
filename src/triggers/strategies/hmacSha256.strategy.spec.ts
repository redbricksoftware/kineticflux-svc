import { signHmacSha256 } from '@kineticflux/runner';
import { HmacSha256Strategy } from './hmacSha256.strategy';

describe('HmacSha256Strategy', () => {
  const secret = 'test-secret';
  const body = Buffer.from(JSON.stringify({ x: 1 }), 'utf8');
  const strategy = new HmacSha256Strategy();

  function signFor(payload: Buffer): string {
    return signHmacSha256({ secret, body: payload });
  }

  it('verifies a body-only signature when no timestamp header is configured', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects body-only signature when sig is wrong', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': 'sha256=deadbeef' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('verifies a `${ts}.${body}` signature when timestamp is in window', () => {
    const ts = new Date().toISOString();
    const signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]);
    const sig = signHmacSha256({ secret, body: signed });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': sig, 'x-kf-timestamp': ts },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects when timestamp is outside the replay window', () => {
    const ts = new Date(Date.now() - 600_000).toISOString(); // 10 min ago
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': 'sha256=ignored', 'x-kf-timestamp': ts },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects when replay protection configured but timestamp header missing', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': sig },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when timestamp header is malformed', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': 'sha256=abc', 'x-kf-timestamp': 'not-a-date' },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });
});
