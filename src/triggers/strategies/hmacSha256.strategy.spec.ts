import { signHmacSha256 } from '@kineticflux/shared-dto/crypto';
import { HmacSha256Strategy } from './hmacSha256.strategy.js';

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

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = signHmacSha256({ secret: emptySecret, body });
    expect(forged).not.toBe(signFor(body)); // fixture integrity
    const result = strategy.verify({
      secret: emptySecret,
      rawBody: body,
      headers: { 'x-kf-signature': forged },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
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

  it('accepts a unix-epoch-seconds timestamp (Stripe/Slack convention)', () => {
    const tsSec = String(Math.floor(Date.now() / 1000)); // e.g. '1717689600'
    const signed = Buffer.concat([Buffer.from(`${tsSec}.`, 'utf8'), body]);
    const sig = signHmacSha256({ secret, body: signed });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': sig, 'x-kf-timestamp': tsSec },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects an epoch-seconds timestamp that is outside the replay window', () => {
    const tsSec = String(Math.floor((Date.now() - 600_000) / 1000)); // 10 min ago
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': 'sha256=ignored', 'x-kf-timestamp': tsSec },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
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

  it('rejects (SIGNATURE_INVALID) when the signature header is absent, no timestamp configured', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: {}, // no x-kf-signature
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('fails fast on a missing signature BEFORE the timestamp/replay gate (returns SIGNATURE_INVALID, not REPLAY_WINDOW_EXPIRED)', () => {
    // A request with no signature header but a stale timestamp must surface the
    // missing-signature failure, not the replay-window failure — the early
    // return short-circuits the timestamp gate entirely.
    const staleTs = new Date(Date.now() - 600_000).toISOString();
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-timestamp': staleTs }, // timestamp present, signature absent
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a future timestamp beyond replayWindowSeconds + 60s as REPLAY_WINDOW_EXPIRED (Math.abs branch)', () => {
    // Math.abs in the drift calculation means timestamps far in the FUTURE
    // (e.g. clock-skew attacks or replays with a future-dated header) are
    // also rejected. This covers the positive-drift branch of |now - ts| > window.
    const futureTs = new Date(Date.now() + 360_000).toISOString(); // 6 min in future (> 5 min window)
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-kf-signature': 'sha256=ignored', 'x-kf-timestamp': futureTs },
      timestampHeader: 'X-Kf-Timestamp',
      replayWindowSeconds: 300,
      signatureHeader: 'X-Kf-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });
});
