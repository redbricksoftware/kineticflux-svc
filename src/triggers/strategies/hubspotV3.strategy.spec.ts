import { createHmac } from 'node:crypto';
import { HubSpotV3SignatureStrategy } from './hubspotV3.strategy.js';

describe('HubSpotV3SignatureStrategy', () => {
  const secret = 'hubspot-app-client-secret';
  const uri = 'https://api.example.com/webhooks/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
  const body = Buffer.from(JSON.stringify([{ subscriptionType: 'contact.creation', objectId: 1 }]), 'utf8');
  const SIG_HEADER = 'X-HubSpot-Signature-v3';
  const TS_HEADER = 'X-HubSpot-Request-Timestamp';
  const strategy = new HubSpotV3SignatureStrategy();

  const NOW = 1_754_827_200_000;
  const now = () => NOW;
  /** HubSpot sends epoch MILLISECONDS in the timestamp header. */
  const ts = String(NOW - 1_000);

  /** `base64(hmacSha256(method + uri + body + timestamp))` — HubSpot's documented v3 scheme. */
  function signFor(opts: { method?: string; uri?: string; body?: Buffer; ts?: string; secret?: string } = {}): string {
    const message = Buffer.concat([Buffer.from(`${opts.method ?? 'POST'}${opts.uri ?? uri}`, 'utf8'), opts.body ?? body, Buffer.from(opts.ts ?? ts, 'utf8')]);
    return createHmac('sha256', opts.secret ?? secret)
      .update(message)
      .digest('base64');
  }

  function verify(overrides: Partial<Parameters<HubSpotV3SignatureStrategy['verify']>[0]> = {}) {
    return strategy.verify({
      secret,
      rawBody: body,
      headers: { 'x-hubspot-signature-v3': signFor(), 'x-hubspot-request-timestamp': ts },
      timestampHeader: TS_HEADER,
      replayWindowSeconds: 300,
      signatureHeader: SIG_HEADER,
      expectedAudience: uri,
      now,
      ...overrides,
    });
  }

  it('verifies a genuine v3 delivery', () => {
    expect(verify()).toEqual({ ok: true });
  });

  it('verifies an array body byte-for-byte (HubSpot batches events)', () => {
    const batch = Buffer.from('[{"subscriptionType":"deal.creation"},{"subscriptionType":"deal.deletion"}]', 'utf8');
    expect(verify({ rawBody: batch, headers: { 'x-hubspot-signature-v3': signFor({ body: batch }), 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: true });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────────
  // Load-bearing: the forged signature below is VALID under the empty secret,
  // so this fails if `hasNoUsableSecret` is removed from the top of verify().

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = signFor({ secret: emptySecret });
    expect(forged).not.toBe(signFor()); // fixture integrity
    expect(verify({ secret: emptySecret, headers: { 'x-hubspot-signature-v3': forged, 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a tampered body under an otherwise-valid signature', () => {
    const tampered = Buffer.from(JSON.stringify([{ subscriptionType: 'contact.creation', objectId: 999 }]), 'utf8');
    expect(verify({ rawBody: tampered })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed with the wrong secret', () => {
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ secret: 'other-app-secret' }), 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the signature header is absent', () => {
    expect(verify({ headers: { 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── The endpoint binding: the whole reason this scheme needs its own class ──

  it('rejects a delivery signed for a DIFFERENT trigger URL (cross-endpoint replay)', () => {
    // A perfectly valid HubSpot delivery captured from another trigger of the
    // same app: same secret, same body, fresh timestamp — only the URI differs.
    const otherUri = 'https://api.example.com/webhooks/11111111-1111-4111-8111-111111111111/99999999-9999-4999-8999-999999999999';
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ uri: otherUri }), 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('FAILS CLOSED when expectedAudience is %s — never falls back to body-only signing', (_label, audience) => {
    // The fallback this guards against would verify a signature computed over
    // the body alone; prove such a signature does NOT get in.
    const bodyOnly = createHmac('sha256', secret).update(body).digest('base64');
    expect(verify({ expectedAudience: audience, headers: { 'x-hubspot-signature-v3': bodyOnly, 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    // …and neither does the correct URI-bound one, because verification is
    // refused outright rather than attempted against a guessed URI.
    expect(verify({ expectedAudience: audience })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed over a non-POST method', () => {
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ method: 'GET' }), 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Replay window (HubSpot documents 5 minutes) ───────────────────────────

  it('rejects a replayed delivery whose timestamp is outside the window', () => {
    const stale = String(NOW - 400_000);
    // Genuinely valid for that timestamp — only its age rejects it.
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ ts: stale }), 'x-hubspot-request-timestamp': stale } })).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('accepts a delivery just inside the window', () => {
    const edge = String(NOW - 299_000);
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ ts: edge }), 'x-hubspot-request-timestamp': edge } })).toEqual({ ok: true });
  });

  it('rejects a future-dated timestamp (clock-skew abuse)', () => {
    const future = String(NOW + 400_000);
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ ts: future }), 'x-hubspot-request-timestamp': future } })).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects when the timestamp header is missing or not configured', () => {
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor() } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    expect(verify({ timestampHeader: null })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it.each([
    ['seconds, not milliseconds', '1754827200'],
    ['non-numeric', 'yesterday'],
    ['ISO-8601', '2026-08-10T12:00:00Z'],
    ['numeric with padding inside', '1754 827200000'],
  ])('rejects a %s timestamp', (_label, badTs) => {
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor({ ts: badTs }), 'x-hubspot-request-timestamp': badTs } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('signs the TRIMMED timestamp it validated (INFO-2: one variable, checked and used)', () => {
    // A proxy padding the header must not desynchronise "what was checked" from
    // "what was signed": the digest below is over the trimmed digits.
    expect(verify({ headers: { 'x-hubspot-signature-v3': signFor(), 'x-hubspot-request-timestamp': `  ${ts}  ` } })).toEqual({ ok: true });
  });

  it('rejects a hex digest presented in place of base64 (wrong encoding)', () => {
    const message = Buffer.concat([Buffer.from(`POST${uri}`, 'utf8'), body, Buffer.from(ts, 'utf8')]);
    const hex = createHmac('sha256', secret).update(message).digest('hex');
    expect(verify({ headers: { 'x-hubspot-signature-v3': hex, 'x-hubspot-request-timestamp': ts } })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });
});
