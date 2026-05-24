/**
 * Static User-Agent prefix → vendor name map. Matched case-insensitively
 * (UA is lowercased before startsWith()). Append entries here to support
 * a new vendor without a code release elsewhere.
 *
 * NOTE: order does NOT matter for correctness, but keeping the most-common
 * prefixes near the top makes the linear scan trivially faster.
 */
export const VENDOR_MAP: ReadonlyArray<readonly [string, string]> = [
  ['stripe/', 'Stripe'],
  ['github-hookshot/', 'GitHub'],
  ['slack-', 'Slack'],
  ['shopify captain hook', 'Shopify'],
  ['sendgrid event webhook', 'SendGrid'],
  ['twilio-', 'Twilio'],
  ['kineticflux/', 'Kineticflux'],
] as const;

export const UNKNOWN_VENDOR = 'Unknown';
