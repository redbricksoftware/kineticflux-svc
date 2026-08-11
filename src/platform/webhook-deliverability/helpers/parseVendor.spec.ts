import { parseVendor } from './parseVendor.js';
import { VENDOR_MAP } from '../vendorMap.const.js';

/**
 * SVC-BUG-231 — these UA strings are the ones the vendors actually send, taken
 * from each vendor's own webhook documentation. They are deliberately NOT
 * derived from `VENDOR_MAP`: the previous version of this spec asserted on
 * fabricated UAs that mirrored the map ('Slack-Webhook/1.0',
 * 'Shopify Captain Hook', 'Sendgrid Event Webhook', 'Twilio-Webhooks/2025'),
 * so the map was validated against itself — four of six vendors bucketed to
 * Unknown against real traffic while the suite stayed green.
 *
 * Rule for future edits: add the string a vendor SENDS here first, then make
 * the map match it. Never the other way round.
 */
const REAL_VENDOR_UAS: Array<[string, string]> = [
  // Stripe — https://docs.stripe.com/webhooks
  ['Stripe/1.0 (+https://stripe.com/docs/webhooks)', 'Stripe'],
  // GitHub — delivery UA is the hookshot build id (docs.github.com/webhooks)
  ['GitHub-Hookshot/044aadd', 'GitHub'],
  // Slack Events API — https://api.slack.com/robots
  ['Slackbot 1.0 (+https://api.slack.com/robots)', 'Slack'],
  // Shopify webhooks
  ['Shopify-Captain-Hook', 'Shopify'],
  // SendGrid Event Webhook
  ['SendGrid Event API', 'SendGrid'],
  // Twilio webhooks
  ['TwilioProxy/1.1', 'Twilio'],
  // GitLab webhooks — https://docs.gitlab.com/user/project/integrations/webhooks/
  ['GitLab/17.1.0-pre', 'GitLab'],
  // Linear webhooks — https://linear.app/developers/webhooks
  ['Linear-Webhook', 'Linear'],
  // Zoom webhooks — https://developers.zoom.us/docs/api/webhooks/
  ['Zoom Marketplace/1.0a', 'Zoom'],
];

describe('parseVendor — real vendor User-Agents (SVC-BUG-231)', () => {
  it.each(REAL_VENDOR_UAS)('buckets the UA %s to %s', (ua, expected) => {
    expect(parseVendor(ua)).toBe(expected);
  });

  it('buckets EVERY externally-supported vendor — none may fall through to Unknown', () => {
    // Guards the exact production symptom: 4 of 6 vendors silently Unknown.
    expect(REAL_VENDOR_UAS.map(([ua]) => parseVendor(ua))).not.toContain('Unknown');
  });

  it('covers every external entry in VENDOR_MAP with a real captured UA', () => {
    // Negative control on the table above: a new map entry added without a real
    // UA to prove it against fails here rather than shipping unverified.
    const mapped = VENDOR_MAP.map(([, name]) => name).filter((name) => name !== 'Kineticflux');
    const asserted = new Set(REAL_VENDOR_UAS.map(([, name]) => name));
    expect([...new Set(mapped)].filter((name) => !asserted.has(name))).toEqual([]);
  });
});

describe('parseVendor — casing, our own UA, and non-matches', () => {
  const cases: Array<[string | null | undefined, string]> = [
    // Case-insensitivity is part of the contract (UA casing varies by product).
    ['stripe/1.0', 'Stripe'],
    ['STRIPE/2.0 (+https://stripe.com/docs/webhooks)', 'Stripe'],
    ['slackbot 1.0 (+https://api.slack.com/robots)', 'Slack'],
    ['SHOPIFY-CAPTAIN-HOOK', 'Shopify'],
    ['GITLAB/17.1.0-PRE', 'GitLab'],
    ['linear-webhook', 'Linear'],
    ['ZOOM MARKETPLACE/1.0A', 'Zoom'],
    // Our own outbound deliveries.
    ['Kineticflux/0.1', 'Kineticflux'],
    // Non-vendor traffic must stay Unknown.
    ['curl/7.84', 'Unknown'],
    ['Mozilla/5.0', 'Unknown'],
    // monday's only captured UA is its underlying HTTP client, not a
    // monday-specific token — deliberately NOT in VENDOR_MAP (see
    // vendorMap.const.ts's T6 sweep note). Guards against a future edit
    // adding it and silently misattributing every node-fetch-based sender.
    ['node-fetch/1.0', 'Unknown'],
    ['', 'Unknown'],
    [null, 'Unknown'],
    [undefined, 'Unknown'],
  ];

  it.each(cases)('parses %s → %s', (ua, expected) => {
    expect(parseVendor(ua)).toBe(expected);
  });

  it('matches on prefix, not substring — a proxy UA quoting the origin is not misattributed', () => {
    expect(parseVendor('corp-proxy/2.0 (upstream: Stripe/1.0)')).toBe('Unknown');
  });
});
