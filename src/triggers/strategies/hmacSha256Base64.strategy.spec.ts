import { createHmac } from 'node:crypto';
import { HmacSha256Base64Strategy } from './hmacSha256Base64.strategy.js';

describe('HmacSha256Base64Strategy', () => {
  const secret = 'test-secret';
  const body = Buffer.from(JSON.stringify({ x: 1 }), 'utf8');
  const strategy = new HmacSha256Base64Strategy();

  function signFor(payload: Buffer): string {
    return `sha256=${createHmac('sha256', secret).update(payload).digest('base64')}`;
  }

  it('verifies a body-only signature when no timestamp header is configured (Typeform shape)', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'typeform-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: true });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = `sha256=${createHmac('sha256', emptySecret).update(body).digest('base64')}`;
    expect(forged).not.toBe(signFor(body)); // fixture integrity
    const result = strategy.verify({
      secret: emptySecret,
      rawBody: body,
      headers: { 'typeform-signature': forged },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong signature', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'typeform-signature': 'sha256=deadbeef==' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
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
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a hex-encoded digest presented in place of the base64 one (wrong encoding, not just wrong bytes)', () => {
    const hexSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'typeform-signature': hexSig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a correctly-computed signature missing the required "sha256=" prefix', () => {
    const bareBase64 = createHmac('sha256', secret).update(body).digest('base64');
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'typeform-signature': bareBase64 },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed with the wrong secret', () => {
    const sig = `sha256=${createHmac('sha256', 'wrong-secret').update(body).digest('base64')}`;
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'typeform-signature': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Typeform-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('honors a custom signatureHeader name', () => {
    const sig = signFor(body);
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-custom-sig': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Custom-Sig',
    });
    expect(result).toEqual({ ok: true });
  });

  // ─── Optional timestamp mixing (unused by Typeform today, but the shape
  // supports future vendors sending this format WITH a timestamp header) ───

  describe('timestamp / replay-window protection', () => {
    const TIMESTAMP_HEADER = 'X-Test-Timestamp';

    it('verifies a `${ts}.${body}` signature when timestamp is in window', () => {
      const ts = new Date().toISOString();
      const signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]);
      const sig = signFor(signed);
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'typeform-signature': sig, [TIMESTAMP_HEADER.toLowerCase()]: ts },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Typeform-Signature',
      });
      expect(result).toEqual({ ok: true });
    });

    it('rejects when timestamp is outside the replay window', () => {
      const ts = new Date(Date.now() - 600_000).toISOString();
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'typeform-signature': 'sha256=ignored', [TIMESTAMP_HEADER.toLowerCase()]: ts },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Typeform-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects when replay protection configured but timestamp header missing', () => {
      const sig = signFor(body);
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { 'typeform-signature': sig },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'Typeform-Signature',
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
        signatureHeader: 'Typeform-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });
  });
});
