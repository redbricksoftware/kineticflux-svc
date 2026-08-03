import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';

/**
 * Manifest-driven registry of connector-scoped webhook triggers.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `TriggerSyncService.extractConnectorWebhookVertices` used to carry one
 * hand-written `if (componentId === '<vendor>.<trigger>')` arm per vendor. With
 * ~15 new typed webhook triggers landing in parallel batches, that made a single
 * ~40-line method the contention point for every trigger agent, and made
 * "did you remember to add your arm?" a review item rather than a mechanical
 * guarantee.
 *
 * Everything that method needed is derivable:
 *   - WHICH vertices are connector webhook triggers → `webhookSignature === true`
 *     on the manifest (already the derivation for
 *     `CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS`).
 *   - The `vendor` tag stored on the trigger config → `manifest.vendor`.
 *   - The signature strategy → the shared default, unless the vendor signs
 *     natively in some other way, which is the ONLY thing left below.
 *
 * Net effect: a new webhook trigger that verifies with the default HMAC scheme
 * needs ZERO edits here and zero edits in `triggerSync.service.ts` — it lights
 * up the moment svc's runner pin carries its manifest.
 *
 * WHY THE STRATEGY TABLE IS NOT ON THE MANIFEST
 * --------------------------------------------
 * Putting `signatureStrategy` on the runner manifest was considered and
 * rejected: a novel strategy needs an svc `SignatureStrategy` class and a
 * `triggers.module.ts` provider regardless, so moving the *declaration* to the
 * runner would not make it a zero-svc-change path — it would only add a
 * three-repo change (shared-dto enum → runner manifest field → svc pin bump) to
 * every strategy addition, and couple the headless engine manifest to an
 * svc-internal implementation choice. One line in the table below is cheaper and
 * keeps svc independent of which vendors currently carry the flag.
 */

/** The subset of `WebhookTriggerConfig` that describes how a request is verified. */
export interface ConnectorWebhookSignatureSpec {
  signatureStrategy: SignatureStrategyENUM;
  signatureHeader: string;
  timestampHeader: string | null;
  /**
   * Per-vendor replay window, in seconds. OPTIONAL — omit to inherit the
   * platform default (`DEFAULT_WEBHOOK_TRIGGER_CONFIG.replayWindowSeconds`,
   * 300s), which is what every vendor documenting a 5-minute tolerance wants.
   *
   * Set it only when the vendor documents something tighter (Calendly: 180s).
   * Putting it here rather than in the strategy class keeps the window
   * persisted per-trigger and operator-visible, instead of a constant an
   * operator would have to read the source to discover.
   */
  replayWindowSeconds?: number;
}

/**
 * Applied to every connector webhook trigger that does not appear in
 * {@link CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES}.
 *
 * MUST stay identical to what `configFromToggle(true)` produces in
 * `triggerSync.service.ts` — connector triggers are always signature-required,
 * and the two paths are expected to agree. Pinned by a unit test.
 */
export const DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE: ConnectorWebhookSignatureSpec = {
  signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
  signatureHeader: 'X-Kf-Signature',
  timestampHeader: 'X-Kf-Timestamp',
};

/**
 * Per-componentId signature overrides. **Add an entry here ONLY when the vendor
 * signs its webhooks in a way the default HMAC scheme cannot express** — i.e.
 * when you are also adding a new `SignatureStrategyENUM` member and a matching
 * `SignatureStrategy` class under `src/triggers/strategies/`.
 *
 * Everything else about a new trigger (its id, its vendor tag, its event
 * filters) is derived from the manifest and needs no edit anywhere in svc.
 */
export const CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES: ReadonlyMap<string, ConnectorWebhookSignatureSpec> = new Map<string, ConnectorWebhookSignatureSpec>([
  [
    'adp.adp_trigger',
    {
      // ADP signs with a Bearer token OR an HMAC over the shared secret, and
      // uses its own header. timestampHeader is null in v1: ADP's public docs
      // carry no standard timestamp header, so the replayWindowSeconds check
      // stays inert until they add one.
      signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET,
      signatureHeader: 'X-Adp-Signature',
      timestampHeader: null,
    },
  ],
  [
    'airtable.airtable_webhook_trigger',
    {
      // Airtable's X-Airtable-Content-MAC: hmac-sha256=<hex>, keyed by the
      // base64-decoded MAC secret — different prefix AND keying than the
      // HMAC_SHA256 default, so it needs its own strategy (T-C). No
      // timestamp header exists in Airtable's scheme.
      signatureStrategy: SignatureStrategyENUM.AIRTABLE_HMAC_SHA256,
      signatureHeader: 'X-Airtable-Content-MAC',
      timestampHeader: null,
    },
  ],
  // ── Trigger batch T-A ────────────────────────────────────────────────────
  // Entries are kept alphabetical by componentId so parallel trigger batches
  // adding to this same map merge cleanly.
  [
    'calendly.calendly_events_trigger',
    {
      // `Calendly-Webhook-Signature: t=<unix-seconds>,v1=<hex hmac>` over
      // `${t}.${rawBody}` — Stripe-shaped grammar, so CalendlySignatureStrategy
      // and StripeSignatureStrategy share the TsV1HmacStrategy base class while
      // keeping distinct, vendor-truthful enum members.
      signatureStrategy: SignatureStrategyENUM.CALENDLY_V1,
      signatureHeader: 'Calendly-Webhook-Signature',
      // The timestamp lives INSIDE the signature header (`t=`), where it is
      // signed. A separate timestampHeader would be unauthenticated input.
      timestampHeader: null,
      // Calendly documents ~3 minutes, tighter than the 300s platform default.
      replayWindowSeconds: 180,
    },
  ],
  [
    'shopify.shopify_events_trigger',
    {
      // `X-Shopify-Hmac-Sha256: <base64 hmacSha256(rawBody)>` — BASE64, which
      // is why the existing HMAC_SHA256 strategy (hex, `sha256=` prefixed)
      // cannot serve it.
      signatureStrategy: SignatureStrategyENUM.SHOPIFY_HMAC,
      signatureHeader: 'X-Shopify-Hmac-Sha256',
      // Shopify signs no timestamp, so replay protection is structurally
      // unavailable on this vendor; the ingress-level (triggerId, bodyHash)
      // dedup and the trigger's `webhookId` output are the mitigation.
      timestampHeader: null,
    },
  ],
  [
    'gitlab.gitlab_webhook_trigger',
    {
      // GitLab's X-Gitlab-Token is a PLAIN shared-secret compare (no HMAC) —
      // fits the existing API_KEY strategy as-is; only the header name
      // differs from the API_KEY default (X-Api-Key). No timestamp header.
      signatureStrategy: SignatureStrategyENUM.API_KEY,
      signatureHeader: 'X-Gitlab-Token',
      timestampHeader: null,
    },
  ],
  [
    'monday.monday_webhook_trigger',
    {
      // monday.com signs an HS256 JWT into the Authorization header (not a
      // body HMAC) — needs its own strategy (T-C). See
      // monday-webhook.trigger.ts for the known gaps (challenge-echo
      // handshake + the OAuth-App precondition for the JWT to ever be sent).
      signatureStrategy: SignatureStrategyENUM.MONDAY_JWT,
      signatureHeader: 'Authorization',
      timestampHeader: null,
    },
  ],
  [
    'notion.notion_webhook_trigger',
    {
      // Notion's X-Notion-Signature: sha256=<hex> HMAC-SHA256 over the raw
      // body with no timestamp concatenation is byte-identical to the
      // HMAC_SHA256 default's behavior when timestampHeader is unset — only
      // the header name differs from the default (X-Kf-Signature).
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Notion-Signature',
      timestampHeader: null,
    },
  ],
  [
    'stripe.stripe_events_trigger',
    {
      // `Stripe-Signature: t=<unix-seconds>,v1=<hex hmac>[,v1=…]` over
      // `${t}.${rawBody}`. Multiple v1 values appear during the 24h
      // secret-rotation overlap and are all checked.
      signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
      signatureHeader: 'Stripe-Signature',
      // Timestamp is inside the signature header (`t=`), and signed.
      timestampHeader: null,
      // 300s (Stripe's own library default) == the platform default, so it is
      // intentionally NOT restated here.
    },
  ],
  [
    'zoom.zoom_events_trigger',
    {
      // `x-zm-signature: v0=<hex hmacSha256('v0:' + ts + ':' + rawBody)>`.
      signatureStrategy: SignatureStrategyENUM.ZOOM_V0,
      signatureHeader: 'x-zm-signature',
      // Unlike Stripe/Calendly the timestamp is a separate header — but it is
      // inside the signed message, so it is authenticated and safe to gate on.
      timestampHeader: 'x-zm-request-timestamp',
    },
  ],
  [
    'jira.jira_webhook_trigger',
    {
      // Jira Cloud admin-registered webhooks (System > WebHooks, secret added
      // Feb 2024): `X-Hub-Signature: sha256=<hex hmacSha256(rawBody)>`, no
      // timestamp header. Byte-identical to the existing HMAC_SHA256 default
      // shape (hex, `sha256=` prefix) — only the header name and the absence
      // of a timestamp differ, so this reuses HMAC_SHA256 rather than a new
      // strategy class. Verified against developer.atlassian.com +
      // community.atlassian.com, 2026-08-02.
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Hub-Signature',
      timestampHeader: null,
    },
  ],
  [
    'linear.linear_webhook_trigger',
    {
      // Linear `Linear-Signature`: hex HMAC-SHA256 of the raw body, no
      // prefix, no timestamp mixed into the signed payload (linear.app/
      // developers/webhooks, verified 2026-08-02; Linear separately sends
      // `Linear-Timestamp` for a client-side replay check, but does not
      // include it in the signed payload, so timestampHeader stays null
      // here rather than changing what bytes are signed).
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256_HEX,
      signatureHeader: 'Linear-Signature',
      timestampHeader: null,
    },
  ],
  [
    'typeform.typeform_webhook_trigger',
    {
      // Typeform `Typeform-Signature`: `sha256=<base64 hmacSha256(rawBody)>`,
      // no timestamp header (typeform.com/developers/webhooks/secure-your-
      // webhooks, verified 2026-08-02).
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256_BASE64,
      signatureHeader: 'Typeform-Signature',
      timestampHeader: null,
    },
  ],
]);

/**
 * Canvas-authored keys copied verbatim from `node.data` into the trigger config.
 *
 * These are the filter fields the runner Trigger classes declare in their
 * `configSchema` — `eventTypes` (array; Slack, ADP, Slack chat) and `eventType`
 * (single; GitHub, Zendesk, whose ingress controllers read `config.eventType`).
 * Copying by KEY rather than by vendor is what keeps this vendor-agnostic: a new
 * trigger using either shape is carried through with no edit here.
 */
const EVENT_TYPES_KEY = 'eventTypes';
const EVENT_TYPE_KEY = 'eventType';

/** Everything `TriggerSyncService` needs to provision one connector webhook trigger. */
export interface ConnectorWebhookTriggerSpec {
  componentId: string;
  /** Stored on `WebhookTriggerConfig.vendor`; drives operator-facing attribution. */
  vendor: string;
  signature: ConnectorWebhookSignatureSpec;
}

/** Excluded: the generic webhook trigger uses the separate `requireSignature` toggle path. */
const GENERIC_WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';

/**
 * Pure derivation, exported so it can be exercised against fabricated manifests
 * — the only honest way to prove a trigger that does not exist yet needs no
 * code change.
 */
export function buildConnectorWebhookTriggerIndex(manifests: ReadonlyArray<{ componentId: string; vendor: string; webhookSignature?: boolean }>): ReadonlyMap<string, ConnectorWebhookTriggerSpec> {
  const index = new Map<string, ConnectorWebhookTriggerSpec>();
  for (const m of manifests) {
    if (m.webhookSignature !== true) continue;
    if (m.componentId === GENERIC_WEBHOOK_TRIGGER_COMPONENT_ID) continue;
    index.set(m.componentId, {
      componentId: m.componentId,
      vendor: m.vendor,
      signature: CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get(m.componentId) ?? DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE,
    });
  }
  return index;
}

/**
 * The live index, derived from the pinned runner's manifests.
 *
 * A stale runner pin shrinks this map and silently stops provisioning connector
 * signing secrets — guarded by a unit test that names ADP and Slack explicitly.
 */
export const CONNECTOR_WEBHOOK_TRIGGER_INDEX: ReadonlyMap<string, ConnectorWebhookTriggerSpec> = buildConnectorWebhookTriggerIndex(ALL_MANIFESTS);

/**
 * Component ids of connector-specific webhook triggers that require a Trigger
 * row with a server-side `signingSecretRefId`.
 *
 * Kept as a named export (and re-exported from `triggerSync.service.ts`) because
 * it is the established public surface; it is now a projection of
 * {@link CONNECTOR_WEBHOOK_TRIGGER_INDEX} rather than an independent derivation,
 * so the two can no longer drift.
 *
 * Spec: 2026-06-28-connector-webhook-signing-secret-reveal-design.md
 */
export const CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS: ReadonlySet<string> = new Set(CONNECTOR_WEBHOOK_TRIGGER_INDEX.keys());

/**
 * Build the connector-specific slice of `WebhookTriggerConfig` for one vertex.
 *
 * Deliberately takes the raw node data rather than a typed shape: the canvas
 * writes trigger filters as loose keys on `node.data`, and this function is the
 * single place that decides which of them are trusted into the stored config.
 */
export function buildConnectorWebhookExtraConfig(spec: ConnectorWebhookTriggerSpec, nodeData: Record<string, unknown>): Record<string, unknown> {
  const extraConfig: Record<string, unknown> = {
    signatureStrategy: spec.signature.signatureStrategy,
    signatureHeader: spec.signature.signatureHeader,
    timestampHeader: spec.signature.timestampHeader,
    vendor: spec.vendor,
    // Only written when the vendor overrides it, so triggers on the platform
    // default keep a config byte-identical to what they produced before.
    ...(spec.signature.replayWindowSeconds !== undefined ? { replayWindowSeconds: spec.signature.replayWindowSeconds } : {}),
    // Empty array means "all events" — the same default the hand-written Slack
    // and ADP arms applied.
    [EVENT_TYPES_KEY]: Array.isArray(nodeData[EVENT_TYPES_KEY]) ? nodeData[EVENT_TYPES_KEY] : [],
  };

  // Single-event filter: only written when the canvas actually authored one, so
  // triggers using the array shape keep a config byte-identical to before.
  const single = nodeData[EVENT_TYPE_KEY];
  if (typeof single === 'string' && single.length > 0) {
    extraConfig[EVENT_TYPE_KEY] = single;
  }

  return extraConfig;
}
