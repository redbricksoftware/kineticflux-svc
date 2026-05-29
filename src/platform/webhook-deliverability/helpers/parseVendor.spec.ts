import { parseVendor } from './parseVendor.js';

describe('parseVendor', () => {
  const cases: Array<[string | null | undefined, string]> = [
    ['Stripe/1.0', 'Stripe'],
    ['stripe/1.0', 'Stripe'],
    ['STRIPE/2.0 (+https://stripe.com/docs/webhooks)', 'Stripe'],
    ['GitHub-Hookshot/abc123', 'GitHub'],
    ['Slack-Webhook/1.0', 'Slack'],
    ['Shopify Captain Hook', 'Shopify'],
    ['Sendgrid Event Webhook', 'SendGrid'],
    ['Twilio-Webhooks/2025', 'Twilio'],
    ['Kineticflux/0.1', 'Kineticflux'],
    ['curl/7.84', 'Unknown'],
    ['Mozilla/5.0', 'Unknown'],
    ['', 'Unknown'],
    [null, 'Unknown'],
    [undefined, 'Unknown'],
  ];

  it.each(cases)('parses %s → %s', (ua, expected) => {
    expect(parseVendor(ua)).toBe(expected);
  });
});
