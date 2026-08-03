import { redactSignatureHeader } from './webhook.util.js';

/**
 * MED-1 / INFO-4 (2026-08-03 trigger-workstream security review).
 *
 * `redactSignatureHeader` used to keep everything up to and including the
 * FIRST `=`, on the assumption that `=` is always a scheme delimiter. Shopify's
 * `X-Shopify-Hmac-Sha256` is a bare base64 digest whose only `=` is trailing
 * padding, so the entire HMAC was written to `webhook_deliveries.sigHeader`.
 *
 * The table below pins the header shape of EVERY vendor in
 * `CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES` plus the two generic defaults, and
 * asserts — for all of them, not just Shopify — that no signature material
 * survives redaction.
 */

/** 64-char lowercase hex, the shape every hex HMAC-SHA256 digest takes. */
const HEX_DIGEST = '06009c2e198240a7bd5964eecf3e4ed59917e152a2e241f34c1d981bca12b430';
const HEX_DIGEST_2 = 'f1d2c3b4a596877869504132231425160718293a4b5c6d7e8f90a1b2c3d4e5f6';
/** 44-char base64 SHA-256 digest — note the `=` PADDING at the end. */
const B64_DIGEST = 'BgCcLhmCQKe9WWTuzz5O1ZkX4VKi4kHzTB2YG8oStDA=';
const B64_DIGEST_TYPEFORM = 'CsfTcrplRSZ9JMM2/SA2bw9thO/dxQN9/opIvhlatLg=';
/** `randomBytes(32).toString('hex')` — the platform-minted signing secret. */
const PLATFORM_SECRET = '61b05fb68927ca70a33ed5a18d468ff1519777c95475b90ac462e8d8749c6f9e';
/** A real HS256 JWT (base64url, no padding, three segments). */
const MONDAY_JWT_SIGNATURE = '4Wm0GJ1s0zvGDcqiG9pTz2NNoJfF7XQvVZyq6C2m0Yc';
const MONDAY_JWT = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhY2NvdW50SWQiOjEsImF1ZCI6Imh0dHBzOi8va2YuZXhhbXBsZS93ZWJob29rcy9mL3QiLCJpYXQiOjE3MTc2ODk2MDAsImV4cCI6MTcxNzY4OTkwMH0.${MONDAY_JWT_SIGNATURE}`;

const FINGERPRINT = /…[0-9a-f]{8}$/;

/**
 * [label, header value, the substring that MUST NOT survive, expected prefix].
 * `expected prefix` is '' when nothing but the fingerprint may be kept.
 */
const VENDOR_HEADERS: ReadonlyArray<readonly [string, string, string, string]> = [
  // ── The regression this table exists for ─────────────────────────────────
  ['shopify  X-Shopify-Hmac-Sha256 (bare base64, `=` is PADDING)', B64_DIGEST, B64_DIGEST.slice(0, -1), ''],
  // ── Every other override-table vendor ────────────────────────────────────
  ['adp      X-Adp-Signature (sha256=<hex>)', `sha256=${HEX_DIGEST}`, HEX_DIGEST, 'sha256='],
  ['adp      Authorization: Bearer <shared secret>', `Bearer ${PLATFORM_SECRET}`, PLATFORM_SECRET, ''],
  ['airtable X-Airtable-Content-MAC (hmac-sha256=<hex>)', `hmac-sha256=${HEX_DIGEST}`, HEX_DIGEST, 'hmac-sha256='],
  ['calendly Calendly-Webhook-Signature (t=…,v1=<hex>)', `t=1717689600,v1=${HEX_DIGEST}`, HEX_DIGEST, 't='],
  ['gitlab   X-Gitlab-Token (the secret ITSELF, bare hex)', PLATFORM_SECRET, PLATFORM_SECRET, ''],
  ['monday   Authorization: <HS256 JWT>', MONDAY_JWT, MONDAY_JWT_SIGNATURE, ''],
  ['monday   Authorization: Bearer <HS256 JWT>', `Bearer ${MONDAY_JWT}`, MONDAY_JWT_SIGNATURE, ''],
  ['notion   X-Notion-Signature (sha256=<hex>)', `sha256=${HEX_DIGEST}`, HEX_DIGEST, 'sha256='],
  ['stripe   Stripe-Signature (t=…,v1=<hex>,v1=<hex> rotation overlap)', `t=1717689600,v1=${HEX_DIGEST},v1=${HEX_DIGEST_2}`, HEX_DIGEST, 't='],
  ['zoom     x-zm-signature (v0=<hex>)', `v0=${HEX_DIGEST}`, HEX_DIGEST, 'v0='],
  ['jira     X-Hub-Signature (sha256=<hex>)', `sha256=${HEX_DIGEST}`, HEX_DIGEST, 'sha256='],
  ['linear   Linear-Signature (bare hex, no prefix)', HEX_DIGEST, HEX_DIGEST, ''],
  ['typeform Typeform-Signature (sha256=<base64>)', `sha256=${B64_DIGEST_TYPEFORM}`, B64_DIGEST_TYPEFORM.slice(0, -1), 'sha256='],
  // ── Generic (non-connector) triggers ─────────────────────────────────────
  ['generic  X-Kf-Signature (sha256=<hex>)', `sha256=${HEX_DIGEST}`, HEX_DIGEST, 'sha256='],
  ['generic  X-Api-Key (the secret ITSELF, bare hex)', PLATFORM_SECRET, PLATFORM_SECRET, ''],
];

describe('redactSignatureHeader', () => {
  describe('every vendor header shape (MED-1 table test)', () => {
    it.each(VENDOR_HEADERS)('%s — no signature material survives', (_label, header, material, expectedPrefix) => {
      const redacted = redactSignatureHeader(header);

      // The load-bearing assertion: the secret/digest is GONE. `material` is
      // the digest minus any base64 padding, so a redactor that merely trimmed
      // the trailing `=` would still fail here.
      expect(redacted).not.toContain(material);
      // Nothing of the value survives beyond the (public) algorithm label.
      expect(redacted.replace(FINGERPRINT, '')).toBe(expectedPrefix);

      expect(redacted).toMatch(FINGERPRINT);
      expect(redacted.startsWith(expectedPrefix === '' ? '…' : `${expectedPrefix}…`)).toBe(true);
    });
  });

  describe('the Shopify regression specifically (MED-1)', () => {
    it('does NOT treat base64 padding as a scheme delimiter', () => {
      const redacted = redactSignatureHeader(B64_DIGEST);
      // Pre-fix this returned `${B64_DIGEST}…` — the complete replayable HMAC.
      expect(redacted).not.toContain('BgCcLhmC');
      expect(redacted).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('is length-bounded, so no `=`-terminated digest can leak through it', () => {
      // A base64 digest of any algorithm ends in padding; none of them may be
      // mistaken for a scheme token regardless of digest width.
      for (const digest of ['YWJj=', 'a'.repeat(43) + '=', 'b'.repeat(87) + '=']) {
        expect(redactSignatureHeader(digest)).toMatch(/^…[0-9a-f]{8}$/);
      }
    });
  });

  describe('scheme-token retention rules', () => {
    it.each([
      ['sha256=', `sha256=${HEX_DIGEST}`],
      ['hmac-sha512=', `hmac-sha512=${HEX_DIGEST}`],
      ['t=', `t=1717689600,v1=${HEX_DIGEST}`],
      ['v0=', `v0=${HEX_DIGEST}`],
    ])('keeps the algorithm label %p', (prefix, header) => {
      expect(redactSignatureHeader(header)).toMatch(new RegExp(`^${prefix.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}…[0-9a-f]{8}$`));
    });

    it('drops a "scheme" longer than the 16-char bound', () => {
      expect(redactSignatureHeader(`this-is-far-too-long-to-be-a-scheme=${HEX_DIGEST}`)).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('drops a prefix carrying base64-only characters', () => {
      expect(redactSignatureHeader(`ab+cd/ef=${HEX_DIGEST}`)).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('drops the prefix when too little follows the `=` for it to be a delimiter', () => {
      expect(redactSignatureHeader('sha256=abc')).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('drops a leading `=`', () => {
      expect(redactSignatureHeader(`=${HEX_DIGEST}`)).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('handles a value with no `=` at all', () => {
      expect(redactSignatureHeader('noequalssign')).toMatch(/^…[0-9a-f]{8}$/);
    });

    it('handles the empty string without throwing', () => {
      expect(redactSignatureHeader('')).toMatch(/^…[0-9a-f]{8}$/);
    });
  });

  describe('fingerprint', () => {
    it('is stable for the same value (so duplicate deliveries correlate)', () => {
      expect(redactSignatureHeader(`sha256=${HEX_DIGEST}`)).toBe(redactSignatureHeader(`sha256=${HEX_DIGEST}`));
    });

    it('differs for different values (so a replay is distinguishable from a retry)', () => {
      expect(redactSignatureHeader(`sha256=${HEX_DIGEST}`)).not.toBe(redactSignatureHeader(`sha256=${HEX_DIGEST_2}`));
    });

    it('is 32 bits — a correlation aid, never enough to reconstruct the value', () => {
      const redacted = redactSignatureHeader(PLATFORM_SECRET);
      expect(redacted).toHaveLength('…'.length + 8);
    });
  });
});
