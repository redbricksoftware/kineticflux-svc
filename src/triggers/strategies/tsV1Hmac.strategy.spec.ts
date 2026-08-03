import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { CalendlySignatureStrategy } from './calendly.strategy.js';
import { StripeSignatureStrategy } from './stripe.strategy.js';
import { MAX_TOLERANCE_SECONDS, parseTsV1Header } from './tsV1Hmac.strategy.js';

/**
 * Stripe + Calendly (the `t=…,v1=…` family).
 *
 * Expected digests below are HARD-CODED, computed once out-of-band with
 * node:crypto, NOT recomputed by the test with the same helper the
 * implementation uses. A test that re-derives the expected value through the
 * code under test passes even when both sides are wrong the same way.
 */

// ── Stripe fixtures ─────────────────────────────────────────────────────────
const STRIPE_SECRET = 'whsec_kf_test_secret';
const STRIPE_BODY = '{"id":"evt_1PtestABC","type":"charge.succeeded"}';
const TS = '1717689600'; // 2024-06-06T16:00:00Z
const TS_MS = 1_717_689_600_000;
/** hex HMAC-SHA256("1717689600.<STRIPE_BODY>", STRIPE_SECRET) */
const STRIPE_SIG = 'b838a63be8aaf8e35adc897cc85cc5f368314cb18b8286767c6313dbd15e32b1';
/** Same payload under a DIFFERENT secret — stands in for the pre-rotation secret. */
const STRIPE_ROTATED_SECRET = 'whsec_kf_old_secret';
const STRIPE_ROTATED_SIG = '8ed0f24e259fbf48fadf4bbaae18294fdbf402928d1e8e07c12e805e1409e9d0';

// ── Calendly fixtures ───────────────────────────────────────────────────────
const CALENDLY_KEY = 'calendly_signing_key';
const CALENDLY_BODY = '{"event":"invitee.created","payload":{"email":"bob@example.com"}}';
/** hex HMAC-SHA256("1717689600.<CALENDLY_BODY>", CALENDLY_KEY) */
const CALENDLY_SIG = 'd9e3f38721ffe781c8fa0b477489d3f6b943cb986fdba697ded9d11bf46caa70';

const stripe = new StripeSignatureStrategy();
const calendly = new CalendlySignatureStrategy();

function stripeArgs(overrides: Partial<Parameters<StripeSignatureStrategy['verify']>[0]> = {}) {
  return {
    secret: STRIPE_SECRET,
    rawBody: Buffer.from(STRIPE_BODY, 'utf8'),
    headers: { 'stripe-signature': `t=${TS},v1=${STRIPE_SIG}` },
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'Stripe-Signature',
    now: () => TS_MS,
    ...overrides,
  };
}

describe('parseTsV1Header', () => {
  it('parses the header format Stripe documents verbatim (multi-line shown, single-line sent)', () => {
    // Straight from docs.stripe.com/webhooks/signature.
    const header = 't=1492774577,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd,v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39';
    const parsed = parseTsV1Header(header);
    expect(parsed.timestamp).toBe('1492774577');
    expect(parsed.signatures).toEqual(['5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd']);
  });

  it('collects every v1 value in order (secret-rotation overlap)', () => {
    expect(parseTsV1Header('t=1,v1=aaa,v1=bbb').signatures).toEqual(['aaa', 'bbb']);
  });

  it('caps the candidate list so a huge header cannot amplify HMAC work', () => {
    const many = `t=1,${Array.from({ length: 50 }, (_, i) => `v1=sig${i}`).join(',')}`;
    expect(parseTsV1Header(many).signatures).toHaveLength(8);
  });

  it('takes the FIRST t — a second one cannot refresh a captured header', () => {
    expect(parseTsV1Header('t=111111111,v1=aaa,t=999999999').timestamp).toBe('111111111');
  });

  it('splits on the first = only, so a value containing = is not truncated', () => {
    expect(parseTsV1Header('t=1,v1=abc==').signatures).toEqual(['abc==']);
  });

  it('tolerates whitespace around the pairs', () => {
    const parsed = parseTsV1Header(' t=1717689600 , v1=deadbeef ');
    expect(parsed.timestamp).toBe('1717689600');
    expect(parsed.signatures).toEqual(['deadbeef']);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
    ['no pairs', 'garbage'],
    ['empty values', 't=,v1='],
    ['leading =', '=abc'],
  ])('returns an empty parse for %s', (_label, raw) => {
    const parsed = parseTsV1Header(raw);
    expect(parsed.timestamp === null || parsed.signatures.length === 0).toBe(true);
  });
});

describe('StripeSignatureStrategy', () => {
  it('is registered under the STRIPE_V1 enum member', () => {
    expect(stripe.id).toBe(SignatureStrategyENUM.STRIPE_V1);
  });

  it('accepts a correctly signed request', () => {
    expect(stripe.verify(stripeArgs())).toEqual({ ok: true });
  });

  // ── Negative controls ─────────────────────────────────────────────────────

  it('rejects a tampered body (same signature, one byte changed)', () => {
    const tampered = stripe.verify(stripeArgs({ rawBody: Buffer.from(STRIPE_BODY.replace('charge.succeeded', 'charge.refunded'), 'utf8') }));
    expect(tampered).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Empty-secret structural guard (INFO-1) ──────────────────────────────
  // Shared by both concrete strategies via TsV1HmacStrategy.verify.

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a v1 signature validly computed under a %s secret', (_label, emptySecret) => {
    const forged = createHmac('sha256', emptySecret).update(`${TS}.${STRIPE_BODY}`).digest('hex');
    expect(forged).not.toBe(STRIPE_SIG); // fixture integrity
    expect(stripe.verify(stripeArgs({ secret: emptySecret, headers: { 'stripe-signature': `t=${TS},v1=${forged}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty secret BEFORE the replay-window gate (misconfiguration, not staleness)', () => {
    // Ordering matters for the audit log: an unresolvable secret must read as
    // SIGNATURE_INVALID, not REPLAY_WINDOW_EXPIRED.
    expect(stripe.verify(stripeArgs({ secret: '', now: () => TS_MS + 999_000 }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong signing secret', () => {
    expect(stripe.verify(stripeArgs({ secret: 'whsec_not_the_secret' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature that is valid for a DIFFERENT timestamp (t is part of the signed payload)', () => {
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': `t=1717689601,v1=${STRIPE_SIG}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a missing signature header', () => {
    expect(stripe.verify(stripeArgs({ headers: {} }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a header carrying t but no v1', () => {
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': `t=${TS}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a header carrying v1 but no t', () => {
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': `v1=${STRIPE_SIG}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a non-numeric t rather than widening the parse', () => {
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': `t=2024-06-06T16:00:00Z,v1=${STRIPE_SIG}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('does NOT accept a v0 value as a signature', () => {
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': `t=${TS},v0=${STRIPE_SIG}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Replay window ─────────────────────────────────────────────────────────

  it('rejects a stale request as REPLAY_WINDOW_EXPIRED (301s past a 300s window)', () => {
    expect(stripe.verify(stripeArgs({ now: () => TS_MS + 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects a future-dated request too (clock-skew abuse)', () => {
    expect(stripe.verify(stripeArgs({ now: () => TS_MS - 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('accepts right at the window edge', () => {
    expect(stripe.verify(stripeArgs({ now: () => TS_MS + 300_000 }))).toEqual({ ok: true });
  });

  it('reports REPLAY_WINDOW_EXPIRED without revealing whether the signature was also wrong', () => {
    const result = stripe.verify(stripeArgs({ secret: 'whsec_wrong', now: () => TS_MS + 999_000 }));
    expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  // ── Secret rotation ───────────────────────────────────────────────────────

  it('accepts when ANY of several v1 candidates matches (Stripe rotation overlap)', () => {
    const header = `t=${TS},v1=${STRIPE_ROTATED_SIG},v1=${STRIPE_SIG}`;
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': header } }))).toEqual({ ok: true });
  });

  it('accepts when the matching candidate is FIRST as well as last', () => {
    const header = `t=${TS},v1=${STRIPE_SIG},v1=${STRIPE_ROTATED_SIG}`;
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': header } }))).toEqual({ ok: true });
  });

  it('rejects when none of several candidates matches', () => {
    const header = `t=${TS},v1=${STRIPE_ROTATED_SIG},v1=${'0'.repeat(64)}`;
    expect(stripe.verify(stripeArgs({ headers: { 'stripe-signature': header } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('the rotated-secret fixture really is a different digest (guards a copy-paste fixture)', () => {
    expect(STRIPE_ROTATED_SIG).not.toBe(STRIPE_SIG);
    expect(stripe.verify(stripeArgs({ secret: STRIPE_ROTATED_SECRET, headers: { 'stripe-signature': `t=${TS},v1=${STRIPE_ROTATED_SIG}` } }))).toEqual({ ok: true });
  });

  // ── Tolerance knob ────────────────────────────────────────────────────────

  describe('tolerance resolution', () => {
    const ENV = 'KF_STRIPE_WEBHOOK_TOLERANCE_SECONDS';
    afterEach(() => {
      delete process.env[ENV];
    });

    it('honours the per-trigger replayWindowSeconds when no env override is set', () => {
      expect(stripe.verify(stripeArgs({ replayWindowSeconds: 60, now: () => TS_MS + 61_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
      expect(stripe.verify(stripeArgs({ replayWindowSeconds: 600, now: () => TS_MS + 500_000 }))).toEqual({ ok: true });
    });

    it('lets the env override widen the window for clock-skew remediation', () => {
      process.env[ENV] = '900';
      expect(stripe.verify(stripeArgs({ now: () => TS_MS + 800_000 }))).toEqual({ ok: true });
    });

    it('lets the env override tighten the window', () => {
      process.env[ENV] = '30';
      expect(stripe.verify(stripeArgs({ now: () => TS_MS + 60_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it.each(['0', '-5', 'abc', ' '])('ignores the invalid env value %p instead of disabling the check', (raw) => {
      process.env[ENV] = raw;
      // Falls back to a real window: 301s past is still rejected, and 0 never
      // means "no recency check" (which Stripe explicitly warns against).
      expect(stripe.verify(stripeArgs({ now: () => TS_MS + 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
      expect(stripe.verify(stripeArgs())).toEqual({ ok: true });
    });

    it('clamps an absurd env value to MAX_TOLERANCE_SECONDS', () => {
      process.env[ENV] = '999999';
      const justOverCap = TS_MS + (MAX_TOLERANCE_SECONDS + 1) * 1000;
      expect(stripe.verify(stripeArgs({ now: () => justOverCap }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });

    it('falls back to the vendor default when the persisted window is nonsense', () => {
      expect(stripe.verify(stripeArgs({ replayWindowSeconds: 0, now: () => TS_MS + 299_000 }))).toEqual({ ok: true });
      expect(stripe.verify(stripeArgs({ replayWindowSeconds: 0, now: () => TS_MS + 301_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    });
  });
});

describe('CalendlySignatureStrategy', () => {
  function calendlyArgs(overrides: Partial<Parameters<CalendlySignatureStrategy['verify']>[0]> = {}) {
    return {
      secret: CALENDLY_KEY,
      rawBody: Buffer.from(CALENDLY_BODY, 'utf8'),
      headers: { 'calendly-webhook-signature': `t=${TS},v1=${CALENDLY_SIG}` },
      timestampHeader: null,
      replayWindowSeconds: 180,
      signatureHeader: 'Calendly-Webhook-Signature',
      now: () => TS_MS,
      ...overrides,
    };
  }

  it('is registered under its OWN enum member, not Stripe’s', () => {
    expect(calendly.id).toBe(SignatureStrategyENUM.CALENDLY_V1);
    expect(calendly.id).not.toBe(stripe.id);
  });

  it('accepts a correctly signed request', () => {
    expect(calendly.verify(calendlyArgs())).toEqual({ ok: true });
  });

  it('rejects a tampered body', () => {
    expect(calendly.verify(calendlyArgs({ rawBody: Buffer.from(CALENDLY_BODY.replace('bob@', 'mallory@'), 'utf8') }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong signing key', () => {
    expect(calendly.verify(calendlyArgs({ secret: 'not_the_key' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a missing header', () => {
    expect(calendly.verify(calendlyArgs({ headers: {} }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('enforces the tighter 180s window Calendly documents', () => {
    expect(calendly.verify(calendlyArgs({ now: () => TS_MS + 179_000 }))).toEqual({ ok: true });
    expect(calendly.verify(calendlyArgs({ now: () => TS_MS + 181_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('falls back to 180s — not the platform 300s — when the persisted window is missing', () => {
    // Proves the vendor default lives on the strategy, so a trigger provisioned
    // before the replayWindowSeconds override existed still gets 180s.
    expect(calendly.verify(calendlyArgs({ replayWindowSeconds: 0, now: () => TS_MS + 181_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    expect(calendly.verify(calendlyArgs({ replayWindowSeconds: 0, now: () => TS_MS + 179_000 }))).toEqual({ ok: true });
  });

  it('reads its own env knob, independent of Stripe’s', () => {
    process.env['KF_CALENDLY_WEBHOOK_TOLERANCE_SECONDS'] = '600';
    try {
      expect(calendly.verify(calendlyArgs({ now: () => TS_MS + 500_000 }))).toEqual({ ok: true });
      // Stripe's window is untouched by Calendly's knob.
      expect(stripe.verify(stripeArgs({ now: () => TS_MS + 500_000 }))).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
    } finally {
      delete process.env['KF_CALENDLY_WEBHOOK_TOLERANCE_SECONDS'];
    }
  });

  it('inherits the empty-secret structural guard (INFO-1)', () => {
    const forged = createHmac('sha256', '').update(`${TS}.${CALENDLY_BODY}`).digest('hex');
    expect(forged).not.toBe(CALENDLY_SIG); // fixture integrity
    expect(calendly.verify(calendlyArgs({ secret: '', headers: { 'calendly-webhook-signature': `t=${TS},v1=${forged}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('does not accept a Stripe-signed payload (different key, same grammar)', () => {
    expect(calendly.verify(calendlyArgs({ rawBody: Buffer.from(STRIPE_BODY, 'utf8'), headers: { 'calendly-webhook-signature': `t=${TS},v1=${STRIPE_SIG}` } }))).toEqual({
      ok: false,
      reason: 'SIGNATURE_INVALID',
    });
  });
});
