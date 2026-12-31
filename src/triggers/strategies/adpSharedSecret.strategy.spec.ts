import { signHmacSha256 } from '@kineticflux/shared-dto/crypto';
import { AdpSharedSecretStrategy } from './adpSharedSecret.strategy.js';

describe('AdpSharedSecretStrategy', () => {
  const secret = 'shared-secret';
  const body = Buffer.from(JSON.stringify({ events: [] }), 'utf8');
  const strategy = new AdpSharedSecretStrategy();

  // ─── Existing: no timestamp configured ──────────────────────────────────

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

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────
  // The sharpest case in the whole strategy set: `Authorization: "Bearer "`
  // slices to an EMPTY token, and `constantTimeStringEqual('', '')` is TRUE.
  // Pre-guard this returned {ok:true} — an outright authentication bypass on a
  // trigger row whose secret failed to resolve.

  it.each([
    ['empty secret + bare "Bearer "', '', 'Bearer '],
    ['empty secret + "Bearer" with trailing whitespace', '', 'Bearer    '],
    ['whitespace-only secret + matching bearer token', '   ', 'Bearer    '],
  ])('rejects %s', (_label, emptySecret, authHeader) => {
    const result = strategy.verify({
      secret: emptySecret,
      rawBody: body,
      headers: { authorization: authHeader },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an HMAC validly computed under an empty secret', () => {
    const forged = signHmacSha256({ secret: '', body });
    expect(forged).not.toBe(signHmacSha256({ secret, body })); // fixture integrity
    const result = strategy.verify({
      secret: '',
      rawBody: body,
      headers: { 'x-adp-signature': forged },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Adp-Signature',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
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

  // ─── Replay-window protection ────────────────────────────────────────────

  describe('timestamp / replay-window protection', () => {
    const TIMESTAMP_HEADER = 'X-Adp-Timestamp';

    it('accepts a Bearer token when the timestamp is within the replay window (ISO-8601)', () => {
      const ts = new Date().toISOString();
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: ts },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result.ok).toBe(true);
    });

    it('accepts a Bearer token when the timestamp is within the replay window (unix-epoch-seconds)', () => {
      const tsSec = String(Math.floor(Date.now() / 1000));
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: tsSec },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result.ok).toBe(true);
    });

    it('rejects a stale timestamp (10 min ago) as REPLAY_WINDOW_EXPIRED', () => {
      const staleTs = new Date(Date.now() - 600_000).toISOString(); // 10 min ago
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: staleTs },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects an epoch-seconds timestamp that is outside the replay window', () => {
      const staleSec = String(Math.floor((Date.now() - 600_000) / 1000)); // 10 min ago
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: staleSec },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('rejects a missing timestamp header when timestampHeader is configured', () => {
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}` },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });

    it('rejects a malformed timestamp as SIGNATURE_INVALID', () => {
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: 'not-a-date' },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
    });

    it('uses the injected `now` provider for window calculation', () => {
      // Pin "now" to a known point so the stale-timestamp check is deterministic.
      const pinned = 1_700_000_000_000; // arbitrary epoch ms
      const freshTs = new Date(pinned - 60_000).toISOString(); // 1 min before pinned → in window
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: freshTs },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
        now: () => pinned,
      });
      expect(result.ok).toBe(true);
    });

    it('rejects a future timestamp beyond replayWindowSeconds + 60s as REPLAY_WINDOW_EXPIRED (Math.abs branch)', () => {
      // Math.abs in the drift calculation means timestamps far in the FUTURE
      // (e.g. clock-skew attacks or replays with a future-dated header) are
      // also rejected. This covers the positive-drift branch of |now - ts| > window.
      const futureTs = new Date(Date.now() + 360_000).toISOString(); // 6 min in future (> 5 min window)
      const result = strategy.verify({
        secret,
        rawBody: body,
        headers: { authorization: `Bearer ${secret}`, [TIMESTAMP_HEADER.toLowerCase()]: futureTs },
        timestampHeader: TIMESTAMP_HEADER,
        replayWindowSeconds: 300,
        signatureHeader: 'X-Adp-Signature',
      });
      expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });
  });
});
