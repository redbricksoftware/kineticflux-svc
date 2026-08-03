import { createHmac } from 'node:crypto';
import { HmacSha256HexStrategy } from './hmacSha256Hex.strategy.js';

describe('HmacSha256HexStrategy', () => {
  const secret = 'test-secret';
  const body = Buffer.from(JSON.stringify({ x: 1 }), 'utf8');
  const strategy = new HmacSha256HexStrategy();

  function signFor(payload: Buffer): string {
    return createHmac('sha256', secret).update(payload).digest('hex');
  }

  it('verifies a body-only signature when no timestamp header is configured (Linear shape)', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'linear-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  it('honors an arbitrary configured header name (proves the strategy is not hard-coded to Linear-Signature)', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = createHmac('sha256', emptySecret).update(body).digest('hex');
    expect(forged).not.toBe(signFor(body)); // fixture integrity
    const result = strategy.verify({
      secret: emptySecret,
      rawBody: body,
      headers: { 'linear-signature': forged },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong signature', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'linear-signature': 'deadbeef'.repeat(8) },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the signature header is absent', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a correctly-computed digest carrying a "sha256=" prefix (wrong shape — this strategy expects raw hex, no prefix)', () => {
    const prefixed = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'linear-signature': prefixed },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a base64-encoded digest presented in place of hex (wrong encoding, not just wrong bytes)', () => {
    const base64Sig = createHmac('sha256', secret).update(body).digest('base64');
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'linear-signature': base64Sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed with the wrong secret', () => {
    const sig = createHmac('sha256', 'wrong-secret').update(body).digest('hex');
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'linear-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Linear-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ─── Optional timestamp mixing (unused by Linear/ClickUp today) ──────────

  describe('timestamp / replay-window protection', () => {
    const TIMESTAMP_HEADER = 'X-Test-Timestamp';

    it('verifies a `${ts}.${body}` signature when timestamp is in window', () => {
      const ts = new Date().toISOString();
      const signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]);
      const sig = signFor(signed);
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'linear-signature': sig, [TIMESTAMP_HEADER.toLowerCase()]: ts },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Linear-Signature',
      });
      expect(result).toEqual({ ok: true });
    });

    it('rejects when timestamp is outside the replay window', () => {
      const ts = new Date(Date.now() - 600_000).toISOString();
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'linear-signature': 'ignored', [TIMESTAMP_HEADER.toLowerCase()]: ts },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Linear-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects when replay protection configured but timestamp header missing', () => {
      const sig = signFor(body);
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'linear-signature': sig },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Linear-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });

    it('fails fast on a missing signature BEFORE the timestamp/replay gate', () => {
      const staleTs = new Date(Date.now() - 600_000).toISOString();
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { [TIMESTAMP_HEADER.toLowerCase()]: staleTs },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Linear-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });
  });
});
