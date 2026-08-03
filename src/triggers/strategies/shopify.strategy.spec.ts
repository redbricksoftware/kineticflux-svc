import { createHmac } from 'node:crypto';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { ShopifyHmacStrategy } from './shopify.strategy.js';

/**
 * Expected digest is HARD-CODED (computed once out-of-band with node:crypto),
 * not recomputed by the test through the code under test.
 */
const SECRET = 'shpss_kf_test_secret';
const BODY = '{"id":5678901234567,"email":"jon@example.com"}';
/** base64 HMAC-SHA256(BODY, SECRET) */
const SIG_B64 = 'BgCcLhmCQKe9WWTuzz5O1ZkX4VKi4kHzTB2YG8oStDA=';
/** The SAME digest in hex — the encoding every naive port gets wrong. */
const SIG_HEX = Buffer.from(SIG_B64, 'base64').toString('hex');

const strategy = new ShopifyHmacStrategy();

function args(overrides: Partial<Parameters<ShopifyHmacStrategy['verify']>[0]> = {}) {
  return {
    secret: SECRET,
    rawBody: Buffer.from(BODY, 'utf8'),
    headers: { 'x-shopify-hmac-sha256': SIG_B64 },
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'X-Shopify-Hmac-Sha256',
    ...overrides,
  };
}

describe('ShopifyHmacStrategy', () => {
  it('is registered under the SHOPIFY_HMAC enum member', () => {
    expect(strategy.id).toBe(SignatureStrategyENUM.SHOPIFY_HMAC);
  });

  it('accepts a correctly signed request', () => {
    expect(strategy.verify(args())).toEqual({ ok: true });
  });

  it('is BASE64, not hex — the hex form of the same digest is rejected', () => {
    // This is the assertion that would catch a copy-paste from the generic
    // HMAC_SHA256 strategy, which is hex and `sha256=`-prefixed.
    expect(SIG_HEX).not.toBe(SIG_B64);
    expect(strategy.verify(args({ headers: { 'x-shopify-hmac-sha256': SIG_HEX } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a `sha256=`-prefixed value (the generic strategy’s shape)', () => {
    expect(strategy.verify(args({ headers: { 'x-shopify-hmac-sha256': `sha256=${SIG_B64}` } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Negative controls ───────────────────────────────────────────────────

  it('rejects a tampered body', () => {
    expect(strategy.verify(args({ rawBody: Buffer.from(BODY.replace('jon@', 'mallory@'), 'utf8') }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a body that differs only in whitespace (raw bytes, not re-serialized JSON)', () => {
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2);
    expect(reserialized).not.toBe(BODY);
    expect(strategy.verify(args({ rawBody: Buffer.from(reserialized, 'utf8') }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a wrong client secret', () => {
    expect(strategy.verify(args({ secret: 'shpss_wrong' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a missing signature header', () => {
    expect(strategy.verify(args({ headers: {} }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty signature header', () => {
    expect(strategy.verify(args({ headers: { 'x-shopify-hmac-sha256': '' } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it.each([
    ['not base64 at all', '!!!not-base64!!!'],
    ['truncated', SIG_B64.slice(0, 20)],
    ['one char changed', `${SIG_B64.slice(0, -2)}ZZ`],
    ['padded with junk', `${SIG_B64}AAAA`],
  ])('fails closed WITHOUT throwing on a malformed signature (%s)', (_label, presented) => {
    // Shopify's own sample calls timingSafeEqual on base64-decoded buffers and
    // THROWS on a length mismatch; constantTimeStringEqual must not.
    let result: unknown;
    expect(() => {
      result = strategy.verify(args({ headers: { 'x-shopify-hmac-sha256': presented } }));
    }).not.toThrow();
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Empty-secret structural guard (INFO-1) ──────────────────────────────
  // The assertion this replaced (`args({ secret: '' })` against the REAL
  // fixture signature) held for any wrong secret and proved nothing about
  // empty ones. The load-bearing question is whether a signature genuinely
  // computed UNDER the empty secret verifies — pre-guard, it did.

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s secret', (_label, emptySecret) => {
    const forgedSig = createHmac('sha256', emptySecret).update(BODY).digest('base64');
    // Fixture integrity: this really is the digest the strategy would compute.
    expect(forgedSig).not.toBe(SIG_B64);
    expect(strategy.verify(args({ secret: emptySecret, headers: { 'x-shopify-hmac-sha256': forgedSig } }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty secret against the real-secret fixture too', () => {
    expect(strategy.verify(args({ secret: '' }))).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('reads the header case-insensitively via the configured name', () => {
    expect(strategy.verify(args({ signatureHeader: 'X-SHOPIFY-HMAC-SHA256' }))).toEqual({ ok: true });
  });

  // ── No replay window on this vendor, by vendor design ───────────────────

  it('ignores timestampHeader entirely — Shopify signs no timestamp', () => {
    // An unsigned timestamp header is attacker-controlled; honouring it would
    // look like replay protection while providing none. A stale-looking
    // timestamp must therefore NOT change the outcome either way.
    expect(strategy.verify(args({ timestampHeader: 'X-Made-Up-Timestamp', headers: { 'x-shopify-hmac-sha256': SIG_B64, 'x-made-up-timestamp': '1' } }))).toEqual({ ok: true });
  });

  it('never returns REPLAY_WINDOW_EXPIRED', () => {
    const results = [strategy.verify(args({ replayWindowSeconds: 1 })), strategy.verify(args({ secret: 'wrong', replayWindowSeconds: 1 }))];
    for (const r of results) expect(r).not.toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });
});
