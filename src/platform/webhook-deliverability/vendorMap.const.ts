/**
 * Static User-Agent prefix → vendor name map. Matched case-insensitively
 * (UA is lowercased before startsWith()). Append entries here to support
 * a new vendor without a code release elsewhere.
 *
 * NOTE: order does NOT matter for correctness, but keeping the most-common
 * prefixes near the top makes the linear scan trivially faster.
 *
 * SVC-BUG-231 — every prefix here MUST be the leading token of a UA string the
 * vendor actually sends, quoted in the comment beside it. Four of the six
 * external entries used to be invented ('slack-', 'shopify captain hook',
 * 'sendgrid event webhook', 'twilio-') and matched nothing real, so the
 * vendor-breakdown panel bucketed the majority of genuine deliveries as
 * Unknown. The companion spec (`helpers/parseVendor.spec.ts`) asserts against
 * those verbatim vendor UA strings, NOT against strings derived from this map —
 * a catalog validated only against itself (the SVC-ARCH-035 class) is exactly
 * what let the fabricated prefixes ship green.
 *
 * Prefixes are deliberately cut at the stable vendor token rather than at a
 * version/product suffix, so a vendor bumping `/1.1` → `/2.0`, or renaming the
 * product half of its UA, does not silently drop back into Unknown.
 */
export const VENDOR_MAP: ReadonlyArray<readonly [string, string]> = [
  // "Stripe/1.0 (+https://stripe.com/docs/webhooks)"
  ['stripe/', 'Stripe'],
  // "GitHub-Hookshot/044aadd"
  ['github-hookshot/', 'GitHub'],
  // "Slackbot 1.0 (+https://api.slack.com/robots)" — Slack signs its Events API
  // deliveries with the Slackbot UA; there is no "Slack-Webhook" UA.
  ['slackbot', 'Slack'],
  // "Shopify-Captain-Hook" — hyphenated, not spaced.
  ['shopify-captain-hook', 'Shopify'],
  // "SendGrid Event API" — the Event Webhook's UA names the API, not the webhook.
  ['sendgrid', 'SendGrid'],
  // "TwilioProxy/1.1" — one token, no hyphen. Cut at the vendor name so the
  // rest of the Twilio-family UAs bucket here too.
  ['twilio', 'Twilio'],
  // Our own outbound deliveries.
  ['kineticflux/', 'Kineticflux'],
] as const;

export const UNKNOWN_VENDOR = 'Unknown';
