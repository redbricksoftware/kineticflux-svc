import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { MAX_TOLERANCE_SECONDS } from './tsV1Hmac.strategy.js';
import { ZoomSignatureStrategy } from './zoom.strategy.js';

/**
 * Expected digest is HARD-CODED (computed once out-of-band with node:crypto),
 * not recomputed by the test through the code under test.
 */
const SECRET = 'zoom_secret_token';
const BODY = '{"event":"meeting.started","event_ts":1717689600000}';
const TS = '1717689600'; // x-zm-request-timestamp is unix SECONDS
const TS_MS = 1_717_689_600_000;
/** hex HMAC-SHA256("v0:1717689600:<BODY>", SECRET) */
const SIG = 'v0=35448fe9303089f07a2c91c913a68b1246f1acff626fd88cf11829bcbccacb7b';

const strategy = new ZoomSignatureStrategy();

function args(overrides: Partial<Parameters<ZoomSignatureStrategy['verify']>[0]> = {}) {
  return {
    secret: SECRET,
    rawBody: Buffer.from(BODY, 'utf8'),
    headers: { 'x-zm-signature': SIG, 'x-zm-request-timestamp': TS },
    timestampHeader: 'x-zm-request-timestamp',
    replayWindowSeconds: 300,
    signatureHeader: 'x-zm-signature',
    now: () => TS_MS,
    ...overrides,
  };
}

describe('ZoomSignatureStrategy', () => {
  it('is registered under the ZOOM_V0 enum member', () => {
    expect(strategy.id).toBe(SignatureStrategyENUM.ZOOM_V0);
  });

  it('accepts a correctly signed request', () => {
    expect(strategy.verify(args())).toEqual({ ok: true });
  });

  it('requires the v0= prefix on the header value', () => {
    const bare = SIG.slice('v0='.length);
    expect(strategy.verify(args({ headers: { 'x-zm-signature': bare, 'x-zm-request-timestamp': TS } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Negative controls ───────────────────────────────────────────────────

  it('rejects a tampered body', () => {
    expect(strategy.verify(args({ rawBody: Buffer.from(BODY.replace('started', 'ended'), 'utf8') }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong secret token', () => {
    expect(strategy.verify(args({ secret: 'wrong_token' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed for a DIFFERENT timestamp (ts is inside the signed message)', () => {
    expect(strategy.verify(args({ headers: { 'x-zm-signature': SIG, 'x-zm-request-timestamp': '1717689601' }, now: () => TS_MS }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a missing signature header', () => {
    expect(strategy.verify(args({ headers: { 'x-zm-request-timestamp': TS } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a missing timestamp header', () => {
    expect(strategy.verify(args({ headers: { 'x-zm-signature': SIG } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('fails CLOSED when no timestampHeader is configured at all', () => {
    // A misconfigured override that dropped the timestamp header must not
    // silently degrade into "verify the body only" — the timestamp is part of
    // the signed message, so there is nothing correct to fall back to.
    expect(strategy.verify(args({ timestampHeader: null }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it.each([
    ['non-numeric', 'not-a-timestamp'],
    ['ISO-8601', '2024-06-06T16:00:00Z'],
    ['millisecond value', '1717689600000'],
    ['too short', '12345'],
  ])('rejects a %s timestamp rather than widening the parse', (_label, ts) => {
    expect(strategy.verify(args({ headers: { 'x-zm-signature': SIG, 'x-zm-request-timestamp': ts } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // INFO-2 (2026-08-03 security review): the validated value and the signed
  // value must be the SAME variable. Pre-fix the strategy validated
  // `tsRaw.trim()` but signed `tsRaw`, so a header carrying OWS passed the
  // regex and then hashed different bytes than Zoom did.
  it.each([
    ['leading space', ` ${TS}`],
    ['trailing space', `${TS} `],
    ['both', `  ${TS}  `],
    ['tab', `\t${TS}`],
  ])('validates and SIGNS the same normalised timestamp (%s)', (_label, padded) => {
    expect(padded).not.toBe(TS); // fixture integrity: the padding is really there
    expect(strategy.verify(args({ headers: { 'x-zm-signature': SIG, 'x-zm-request-timestamp': padded } }))).toEqual({ ok: true });
  });

  it('still rejects internal whitespace rather than normalising it away', () => {
    // Only surrounding OWS is stripped; `171 7689600` is not a timestamp.
    expect(strategy.verify(args({ headers: { 'x-zm-signature': SIG, 'x-zm-request-timestamp': '171 7689600' } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('fails closed without throwing on a malformed signature', () => {
    let result: unknown;
    expect(() => {
      result = strategy.verify(args({ headers: { 'x-zm-signature': 'v0=zzz', 'x-zm-request-timestamp': TS } }));
    }).not.toThrow();
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Empty-secret structural guard (INFO-1) ──────────────────────────────
  // The assertion this replaced held for any wrong secret. The load-bearing
  // question is whether a signature genuinely computed UNDER the empty secret
  // verifies — pre-guard, it did.

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const { createHmac } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    const forgedSig = `v0=${createHmac('sha256', emptySecret).update(`v0:${TS}:${BODY}`).digest('hex')}`;
    expect(forgedSig).not.toBe(SIG); // fixture integrity
    expect(strategy.verify(args({ secret: emptySecret, headers: { 'x-zm-signature': forgedSig, 'x-zm-request-timestamp': TS } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty secret against the real-secret fixture too', () => {
    expect(strategy.verify(args({ secret: '' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Replay window ───────────────────────────────────────────────────────

  it('rejects a stale request as REPLAY_WINDOW_EXPIRED', () => {
    expect(strategy.verify(args({ now: () => TS_MS + 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects a future-dated request too', () => {
    expect(strategy.verify(args({ now: () => TS_MS - 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('accepts right at the window edge', () => {
    expect(strategy.verify(args({ now: () => TS_MS + 300_000 }))).toEqual({ ok: true });
  });

  it('checks the window BEFORE the HMAC (a stale request with a bad signature reads as expired)', () => {
    expect(strategy.verify(args({ secret: 'wrong', now: () => TS_MS + 999_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  describe('tolerance resolution', () => {
    const ENV = 'KF_ZOOM_WEBHOOK_TOLERANCE_SECONDS';
    afterEach(() => {
      delete process.env[ENV];
    });

    it('honours the per-trigger replayWindowSeconds', () => {
      expect(strategy.verify(args({ replayWindowSeconds: 60, now: () => TS_MS + 61_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('lets the env override win', () => {
      process.env[ENV] = '900';
      expect(strategy.verify(args({ now: () => TS_MS + 800_000 }))).toEqual({ ok: true });
    });

    it.each(['0', '-1', 'nope'])('ignores the invalid env value %p instead of disabling the check', (raw) => {
      process.env[ENV] = raw;
      expect(strategy.verify(args({ now: () => TS_MS + 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
      expect(strategy.verify(args())).toEqual({ ok: true });
    });

    it('clamps an absurd env value to MAX_TOLERANCE_SECONDS', () => {
      process.env[ENV] = '86400';
      expect(strategy.verify(args({ now: () => TS_MS + (MAX_TOLERANCE_SECONDS + 1) * 1000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });
  });

  // ── The challenge path ──────────────────────────────────────────────────

  describe('endpoint.url_validation challenge', () => {
    it('verifies the challenge request like any other signed delivery', () => {
      // Zoom signs the validation POST identically, and the ingress now answers
      // it via `ZoomEventsTrigger.challengeResponse` — but ONLY on the far side
      // of this verify(). That ordering is what keeps the challenge branch from
      // being an unauthenticated surface for Zoom, so this test is load-bearing:
      // it is the assertion that a validation request is authenticated exactly
      // like every other delivery.
      const body = '{"event":"endpoint.url_validation","event_ts":1717689600000,"payload":{"plainToken":"qgg8vlvZRS6UYooatFL8Aw"}}';
      const { createHmac } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
      const sig = `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${body}`).digest('hex')}`;
      expect(strategy.verify(args({ rawBody: Buffer.from(body, 'utf8'), headers: { 'x-zm-signature': sig, 'x-zm-request-timestamp': TS } }))).toEqual({ ok: true });
    });
  });
});
