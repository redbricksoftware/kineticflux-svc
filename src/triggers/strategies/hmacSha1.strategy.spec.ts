import { createHmac } from 'node:crypto';
import { HmacSha1Strategy } from './hmacSha1.strategy.js';

describe('HmacSha1Strategy', () => {
  const secret = 'intercom-client-secret';
  const body = Buffer.from(JSON.stringify({ type: 'notification_event', topic: 'ping' }), 'utf8');
  const strategy = new HmacSha1Strategy();

  /** The Intercom wire shape: `sha1=<40 hex chars>`. */
  function signFor(payload: Buffer, key = secret): string {
    return `sha1=${createHmac('sha1', key).update(payload).digest('hex')}`;
  }

  function verify(overrides: Partial<Parameters<HmacSha1Strategy['verify']>[0]> = {}) {
    return strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-hub-signature': signFor(body) },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Hub-Signature',
      ...overrides,
    });
  }

  it('verifies a body-only sha1= signature (the Intercom shape)', () => {
    expect(verify()).toEqual({ ok: true });
  });

  it('produces the 40-hex-char digest Intercom documents', () => {
    // Fixture integrity: if this ever stops being 40 hex chars, the digest is
    // not SHA-1 and every other assertion here is about the wrong algorithm.
    expect(signFor(body)).toMatch(/^sha1=[0-9a-f]{40}$/);
  });

  it('honors an arbitrary configured header name (not hard-coded to X-Hub-Signature)', () => {
    expect(verify({ headers: { 'x-vendor-sig': signFor(body) }, signatureHeader: 'X-Vendor-Sig' })).toEqual({ ok: true });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────────
  // Load-bearing: the forged signature below is VALID under the empty secret,
  // so this fails if `hasNoUsableSecret` is removed from the top of verify().

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = signFor(body, emptySecret);
    expect(forged).not.toBe(signFor(body)); // fixture integrity
    expect(verify({ secret: emptySecret, headers: { 'x-hub-signature': forged } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a tampered body under an otherwise-valid signature', () => {
    const tampered = Buffer.from(JSON.stringify({ type: 'notification_event', topic: 'contact.deleted' }), 'utf8');
    expect(verify({ rawBody: tampered })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed with the wrong secret', () => {
    expect(verify({ headers: { 'x-hub-signature': signFor(body, 'wrong-secret') } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the signature header is absent', () => {
    expect(verify({ headers: {} })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects the correct digest without its `sha1=` prefix (wrong shape, not just wrong bytes)', () => {
    const bare = createHmac('sha1', secret).update(body).digest('hex');
    expect(verify({ headers: { 'x-hub-signature': bare } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a SHA-256 digest presented as sha1= (algorithm confusion)', () => {
    const wrongAlgo = `sha1=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(verify({ headers: { 'x-hub-signature': wrongAlgo } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a base64 digest presented in place of hex (wrong encoding)', () => {
    const base64 = `sha1=${createHmac('sha1', secret).update(body).digest('base64')}`;
    expect(verify({ headers: { 'x-hub-signature': base64 } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Optional timestamp mixing (unused by Intercom, shared with the other
  //    shape strategies so the family stays interchangeable) ────────────────

  describe('timestamp / replay-window protection', () => {
    const TIMESTAMP_HEADER = 'X-Test-Timestamp';

    it('verifies a `${ts}.${body}` signature when the timestamp is in window', () => {
      const ts = new Date().toISOString();
      const sig = signFor(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]));
      expect(verify({ headers: { 'x-hub-signature': sig, [TIMESTAMP_HEADER.toLowerCase()]: ts }, timestampHeader: TIMESTAMP_HEADER })).toEqual({ ok: true });
    });

    it('rejects a replayed request whose timestamp is outside the window', () => {
      const ts = new Date(Date.now() - 600_000).toISOString();
      const sig = signFor(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]));
      // The signature is genuinely valid for that timestamp — only its age
      // rejects it, which is what makes this a replay test rather than a
      // restatement of the wrong-signature case.
      expect(verify({ headers: { 'x-hub-signature': sig, [TIMESTAMP_HEADER.toLowerCase()]: ts }, timestampHeader: TIMESTAMP_HEADER })).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects a future-dated timestamp (clock-skew abuse)', () => {
      const ts = new Date(Date.now() + 600_000).toISOString();
      const sig = signFor(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]));
      expect(verify({ headers: { 'x-hub-signature': sig, [TIMESTAMP_HEADER.toLowerCase()]: ts }, timestampHeader: TIMESTAMP_HEADER })).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects when replay protection is configured but the timestamp header is missing', () => {
      expect(verify({ timestampHeader: TIMESTAMP_HEADER })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });
  });
});
