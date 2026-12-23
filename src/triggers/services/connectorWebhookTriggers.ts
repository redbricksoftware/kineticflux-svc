import { withDefaultInputs } from '../../cost/default-inputs.js';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, SessionKeyStrategyENUM, SignatureStrategyENUM, type Trigger } from '@kineticflux/shared-dto';
import { eventFilterFor, eventNamesOf, filterHeaders } from '@kineticflux/runner/challenges';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { MIN_VERIFY_TOKEN_LENGTH, MAX_VERIFY_TOKEN_LENGTH } from '@kineticflux/runner/challenges';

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

/**
 * WHO MINTS THE SIGNING SECRET for a connector webhook trigger.
 *
 * This is a PROPERTY OF THE VENDOR, never a user choice — it is declared once
 * per componentId in {@link CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES} and drives
 * the provisioning path:
 *
 *  - `PLATFORM_MINTED` (default): svc generates 32 random bytes, stores them in
 *    Vault and reveals the plaintext once. The operator pastes OUR secret into
 *    the vendor's webhook form. This is the langflow-style contract every
 *    generic webhook trigger has always had, and it is unchanged.
 *  - `VENDOR_MINTED`: the vendor generates the signing secret itself and never
 *    accepts a caller-supplied one (Stripe's `whsec_…`, Shopify's app client
 *    secret, Zoom's Secret Token, Airtable's `macSecretBase64`, Notion's
 *    `verification_token`, monday's App Signing Secret). Minting our own would
 *    produce two one-way generators that can never agree — every legitimate
 *    delivery would 401. These triggers are provisioned WITHOUT a signing
 *    secret and stay in a fail-closed "awaiting vendor secret" state until an
 *    operator supplies the vendor's value through the explicit intake path
 *    (`PUT …/triggers/:triggerId/signing-secret`).
 *
 * The two are mutually exclusive by construction: the intake path REFUSES a
 * secret for a PLATFORM_MINTED trigger (so nobody can downgrade the generic
 * path to a weak hand-picked secret), and rotation REFUSES to re-mint over a
 * VENDOR_MINTED trigger (which would break a working trigger).
 *
 * Lives in svc rather than shared-dto because it is a property of svc's
 * provisioning table, not of the wire DTOs — no consumer outside svc needs it
 * as a type. It IS persisted into `Trigger.config` (jsonb) under
 * `secretProvenance`, which the UI reads back to decide whether to prompt.
 */
export enum SecretProvenanceENUM {
  PLATFORM_MINTED = 'PLATFORM_MINTED',
  VENDOR_MINTED = 'VENDOR_MINTED',
}

/** Config key holding {@link SecretProvenanceENUM} on a provisioned trigger. */
export const SECRET_PROVENANCE_KEY = 'secretProvenance';

/**
 * Config key set to `true` once an operator has supplied the vendor's secret.
 *
 * Deliberately NOT derived from `signingSecretRefId != null`: a trigger
 * provisioned BEFORE this fix landed already holds a platform-minted hex ref
 * that provably cannot verify the vendor's signature. Deriving from the ref
 * would make such a row look supplied and silently stop the UI prompting.
 * An explicit flag, written only by the intake path, is correct for both the
 * fresh (no ref) and the legacy (stale ref) shapes — and lets the drift
 * reconcile (MED-4) flip `secretProvenance` without ever touching the stored
 * secret ref.
 */
export const SIGNING_SECRET_SUPPLIED_KEY = 'signingSecretSupplied';

/** Whether a request was ever verified with the secret that was supplied last. */
export const SIGNING_SECRET_PROVEN_KEY = 'signingSecretProven';

/** The subset of `WebhookTriggerConfig` that describes how a request is verified. */
export interface ConnectorWebhookSignatureSpec {
  signatureStrategy: SignatureStrategyENUM;
  signatureHeader: string;
  timestampHeader: string | null;
  /**
   * Who mints the signing secret. OPTIONAL — omit for the overwhelmingly
   * common `PLATFORM_MINTED` case so a platform-minted trigger's persisted
   * config stays byte-identical to what it produced before this field existed.
   *
   * Set `VENDOR_MINTED` ONLY with vendor documentation in hand showing the
   * secret is generated by the vendor and cannot be supplied by the caller.
   */
  secretProvenance?: SecretProvenanceENUM;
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
 * Per-componentId signature overrides. An entry belongs here for exactly two
 * reasons, and nothing else about a new trigger (its id, its vendor tag, its
 * event filters) needs an edit anywhere in svc — those are derived from the
 * manifest:
 *
 *  1. **The vendor signs in a way the default HMAC scheme cannot express** —
 *     i.e. you are also adding a `SignatureStrategyENUM` member and a matching
 *     `SignatureStrategy` class under `src/triggers/strategies/`. This is the
 *     original and most common reason.
 *  2. **The vendor MINTS the signing secret** ({@link SecretProvenanceENUM}),
 *     which changes the provisioning path whether or not the signature scheme
 *     differs. Both Slack triggers and Zendesk are here for this reason alone:
 *     their controllers implement the vendor's scheme and never read
 *     `signatureStrategy`, so they restate the default trio verbatim and the
 *     entry exists purely to declare `VENDOR_MINTED`.
 *
 * An entry that does neither is dead weight, and a unit test rejects it.
 */
export const CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES: ReadonlyMap<string, ConnectorWebhookSignatureSpec> = new Map<string, ConnectorWebhookSignatureSpec>([
  // Entries are kept ALPHABETICAL by componentId: a new trigger's override
  // inserts at its sorted position, so parallel trigger batches adding to
  // this same map touch different line ranges and merge cleanly. Pinned by
  // the "entries are sorted by componentId" unit test so it cannot drift.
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
      // `macSecretBase64` is returned ONCE in the response body of
      // `POST /v0/bases/{baseId}/webhooks`. The create call takes no secret
      // parameter, so the caller cannot choose it.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    },
  ],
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
    'clickup.clickup_events_trigger',
    {
      // ClickUp's `X-Signature` is a bare hex HMAC-SHA256 of the raw body — no
      // prefix, no timestamp — i.e. byte-identical to Linear's wire format, so
      // it reuses HMAC_SHA256_HEX through this entry rather than a new class
      // (developer.clickup.com "Webhook signature", verified 2026-08-10).
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256_HEX,
      signatureHeader: 'X-Signature',
      // ClickUp signs no timestamp, so replay protection is structurally
      // unavailable on this vendor; the ingress-level (triggerId, bodyHash)
      // dedup is the mitigation, same as Shopify.
      timestampHeader: null,
      // `webhook.secret` is returned ONCE in the response body of
      // `POST /api/v2/team/{team_id}/webhook`. The create call takes no secret
      // parameter, so the caller cannot choose it. This is exactly the property
      // that made ClickUp "skipped, not shipped" in batch T-B — the
      // `PUT …/signing-secret` intake path (HIGH-1 remediation) is what
      // unblocked it, and the note on HmacSha256HexStrategy foresaw this.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
    'hubspot.hubspot_events_trigger',
    {
      // `X-HubSpot-Signature-v3: <base64 hmacSha256("POST" + requestUri +
      // rawBody + timestamp)>` with `X-HubSpot-Request-Timestamp` in
      // MILLISECONDS — the only scheme here that signs the request URI, so it
      // needs its own strategy (developers.hubspot.com "Validating requests",
      // verified 2026-08-10).
      signatureStrategy: SignatureStrategyENUM.HUBSPOT_V3,
      signatureHeader: 'X-HubSpot-Signature-v3',
      // Separate header, but it is inside the signed message, so it is
      // authenticated and safe to gate on.
      timestampHeader: 'X-HubSpot-Request-Timestamp',
      // HubSpot documents "reject if older than 5 minutes" == the 300s platform
      // default, so it is intentionally NOT restated here.
      // Keyed by the APP's client secret, issued by HubSpot when the app is
      // created. There is no per-subscription secret and no way to set one.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    },
  ],
  [
    'intercom.intercom_events_trigger',
    {
      // Intercom's `X-Hub-Signature: sha1=<hex hmacSha1(rawBody)>` — SHA-1 is
      // the only scheme Intercom documents, which is why HMAC_SHA1 exists;
      // see HmacSha1Strategy for why verifying it beats not verifying at all
      // (developers.intercom.com webhook models, verified 2026-08-10).
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA1,
      signatureHeader: 'X-Hub-Signature',
      // Intercom signs no timestamp; the envelope's `created_at` is body data,
      // not an authenticated header, so it must not be gated on.
      timestampHeader: null,
      // Keyed by the app's `client_secret` from its Basic Info page. Intercom
      // generates it; the subscriber cannot set it.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
      // VENDOR_MINTED despite Linear's GraphQL `WebhookCreateInput.secret`
      // being caller-suppliable (orchestrator ruling 2026-08-03). kineticflux
      // never auto-registers vendor webhooks — an operator creates them in the
      // vendor's own console, and Linear's Settings › API › Webhooks UI MINTS
      // and displays the signing secret rather than accepting one. The
      // API-created path (where the operator does choose the value) still
      // works: they supply the value they chose. The failure modes are
      // asymmetric — classified PLATFORM_MINTED, a UI-created webhook 401s
      // silently and invisibly; classified VENDOR_MINTED, an API-creator
      // pastes a secret they already hold. Fail-safe wins.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    },
  ],
  [
    'monday.monday_webhook_trigger',
    {
      // monday.com signs an HS256 JWT into the Authorization header (not a
      // body HMAC) — needs its own strategy (T-C). The `create_webhook`
      // challenge is answered ahead of this strategy by the ingress's unsigned
      // challenge probe (monday sends it with no signature at all); see
      // monday-webhook.trigger.ts for the remaining OAuth-App precondition
      // before the JWT is ever sent.
      signatureStrategy: SignatureStrategyENUM.MONDAY_JWT,
      signatureHeader: 'Authorization',
      timestampHeader: null,
      // The JWT is signed with the monday App's Signing Secret, shown in the
      // app's configuration screen. It is issued by monday per app; the
      // webhook-create call accepts no secret.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
      // Keyed by the `verification_token` that Notion generates and sends once,
      // unsigned, when the subscription is created or its author clicks "Resend
      // token". Notion shows it nowhere: see `handshakeTokenOf`.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
      // Keyed by the APP's client secret ("API secret key"), issued by Shopify
      // when the app is created. There is no per-webhook secret and no way to
      // set it — every Shopify webhook for an app is signed with that value.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      // Shopify signs no timestamp, so replay protection is structurally
      // unavailable on this vendor; the ingress-level (triggerId, bodyHash)
      // dedup and the trigger's `webhookId` output are the mitigation.
      timestampHeader: null,
    },
  ],
  // ── Slack (both triggers) ────────────────────────────────────────────────
  // These two are here ONLY to declare `secretProvenance`. Their signature
  // fields restate the platform default because both are verified by
  // `SlackEventsTriggerController`, which implements Slack's v0 scheme
  // (`v0=hex(hmacSha256("v0:{ts}:{rawBody}"))` over X-Slack-Signature +
  // X-Slack-Request-Timestamp) directly and never reads `signatureStrategy`.
  // Restating rather than inventing a SLACK_V0 member keeps the stored config
  // byte-identical to what these rows already carry.
  //
  // WHY VENDOR_MINTED: Slack's Signing Secret is generated by Slack (App →
  // Basic Information → App Credentials) and can only be REGENERATED, never
  // set — no API and no dashboard field accepts a caller-supplied value. Under
  // the platform-minted default, `createForVertex` minted a random 32-byte hex
  // that can never equal it, and `setSigningSecret` then REFUSED the operator's
  // real secret with `trigger_secret_is_platform_minted`. That is verbatim the
  // failure `createForVertex`'s HIGH-1 comment exists to prevent ("two one-way
  // generators that can never agree — every legitimate delivery 401'd"); the
  // HIGH-1 sweep simply missed Slack. `docs/component-prose/slack-events.trigger.html`
  // has always documented the setup as "copy the Signing Secret, paste it into
  // the trigger", which IS the VENDOR_MINTED intake path.
  //
  // Reclassifying cannot break a working trigger, because none can be working:
  // ingress never reads `secretProvenance`, so no delivery outcome changes; the
  // MED-4 reconcile writes the flag without touching `signingSecretRefId`; and
  // an existing row simply starts reading as "awaiting vendor secret", which is
  // its true state. It OPENS the intake path (the only way a Slack trigger can
  // ever verify) and CLOSES rotate (which only ever minted another dead secret).
  [
    'slack.slack_chat_trigger',
    {
      signatureStrategy: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureStrategy,
      signatureHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureHeader,
      timestampHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.timestampHeader,
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    },
  ],
  [
    'slack.slack_events_trigger',
    {
      signatureStrategy: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureStrategy,
      signatureHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureHeader,
      timestampHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.timestampHeader,
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
      // The endpoint secret (`whsec_…`) is minted by Stripe when the endpoint
      // is created and revealed in the Dashboard / create-endpoint response.
      // `POST /v1/webhook_endpoints` has no secret parameter.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
  [
    'whatsapp.whatsapp_messages_trigger',
    {
      // Meta's `X-Hub-Signature-256: sha256=<hex hmacSha256(rawBody)>` with no
      // timestamp concatenation is byte-identical to the HMAC_SHA256 default's
      // behaviour when `timestampHeader` is unset — only the header name
      // differs. Same reuse `jira.jira_webhook_trigger` already makes for the
      // v1 `X-Hub-Signature`. (developers.facebook.com/docs/graph-api/webhooks/
      // getting-started#event-notifications, verified 2026-08-11.)
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Hub-Signature-256',
      // Meta sends no timestamp header and signs none, so replay protection is
      // structurally unavailable on this vendor — the same position Shopify is
      // in. The platform-level mitigation is the ingress (triggerId, bodyHash)
      // dedup plus MED-3's cross-vendor replay guard; that bounds the window
      // rather than closing the gap. Downstream dedup on the trigger's
      // `messageId` output is a flow-author choice, not a platform control, so
      // it is not counted here.
      timestampHeader: null,
      // Keyed by the Meta App Secret, generated by Meta on App Settings →
      // Basic and only ever regenerated there — the app-subscription call takes
      // no secret parameter, so the caller cannot choose it.
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    },
  ],
  [
    'zendesk.zendesk_events_trigger',
    {
      // Here ONLY to declare `secretProvenance`, like Slack above:
      // ZendeskEventsTriggerController verifies Zendesk's scheme itself.
      signatureStrategy: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureStrategy,
      signatureHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.signatureHeader,
      timestampHeader: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.timestampHeader,
      // Zendesk generates the secret when the webhook is created. An admin can
      // reveal or reset it, not set it
      // (developer.zendesk.com/documentation/webhooks/verifying/).
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
      // Keyed by the app's "Secret Token", generated by Zoom on the app's
      // Feature page (regenerate-only; not settable).
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
export const EVENT_TYPES_KEY = 'eventTypes';
export const EVENT_TYPE_KEY = 'eventType';

/**
 * Chat-trigger session scoping (`slack.slack_chat_trigger`). Copied by KEY like
 * the event filters above, and for the same reason: it is a canvas-authored
 * user choice, not something this table declares.
 */
export const SESSION_KEY_STRATEGY_KEY = 'sessionKeyStrategy';

/**
 * `node.data` key holding a vendor endpoint-VERIFICATION token (Meta's
 * `hub.verify_token`). `WebhookIngressService.verify` reads it from the
 * published graph; it is NOT copied into the trigger config.
 *
 * WHY THIS IS CANVAS CONFIG AND NOT A SECRET REF
 * ----------------------------------------------
 * Meta transmits this value in a QUERY STRING on the GET handshake, where
 * access logs, proxies and referrers record it. Routing the delivery-signing
 * key (the App Secret, which stays in Vault) through there would leak the key
 * that forges deliveries — so the two are separate values by construction.
 *
 * What it protects is correspondingly narrow: it stops a third party who
 * already knows both endpoint UUIDs from completing a Meta webhook
 * subscription against this endpoint. Their deliveries would still fail
 * `X-Hub-Signature-256` against the stored App Secret, so nothing is ever
 * accepted on the strength of this token alone.
 */
export const VERIFY_TOKEN_KEY = 'verifyToken';

/**
 * Bounds on the canvas-authored verification token.
 *
 * IMPORTED, NOT MIRRORED. These are the very constants the runner responder
 * enforces at handshake time, re-exported through the light
 * `@kineticflux/runner/challenges` entry — so there is exactly ONE definition
 * and the save-time bound cannot drift from the runtime one. Two independently
 * maintained numbers here would produce the silent failure this import exists
 * to prevent: a token the canvas accepts but every handshake then rejects with
 * an opaque 401, visible to the operator only as "verification failed" inside
 * the vendor's dashboard.
 *
 * A value outside the bounds counts as absent, which makes the responder fail
 * closed.
 */
export { MIN_VERIFY_TOKEN_LENGTH, MAX_VERIFY_TOKEN_LENGTH } from '@kineticflux/runner/challenges';

/** Non-strings, blanks, too-short and over-long values become `null` ("absent"). */
export function normalizeVerifyToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const token = raw.trim();
  if (token.length < MIN_VERIFY_TOKEN_LENGTH || token.length > MAX_VERIFY_TOKEN_LENGTH) return null;
  return token;
}

/**
 * Bounds on the canvas-authored event filters (LOW-1).
 *
 * The flow-save path writes `node.data` straight into the `Trigger.config`
 * jsonb without ever passing through class-validator, so the PATCH path's
 * `@IsArray() @IsString({ each: true })` was no protection here — the two
 * write paths disagreed and only the PATCH one was guarded. The runner walks
 * this array with `selected.includes(...)` on EVERY delivery, so an unbounded
 * array is both storage bloat and per-delivery CPU.
 *
 * 200 filters is well past any vendor's event catalogue (an empty array already
 * means "all events", so nobody enumerates one). 128 chars comfortably clears
 * the longest real event name (`payment_intent.amount_capturable_updated`).
 */
export const MAX_EVENT_TYPES = 200;
export const MAX_EVENT_TYPE_LENGTH = 128;

/**
 * LOW-1: coerce a canvas-authored `eventTypes` value into a bounded string
 * array. Non-arrays become `[]` ("all events"); non-string, blank (after trim)
 * and over-long elements are DROPPED rather than rejected, because a bad filter
 * must never abort a flow save — the same posture the malformed-schedule arm
 * in TriggerSyncService already takes.
 *
 * Each element is TRIMMED before bounds-checking, mirroring
 * {@link normalizeVerifyToken}'s policy. Without it a canvas author's stray
 * whitespace (`' push'`) persists verbatim and then silently never matches the
 * vendor's `'push'` in {@link matchesEventTypeFilter} (strict `includes` /
 * `===`) — a filter that does nothing, exactly the "control that silently does
 * nothing" class this file already guards against. Vendor event-type tokens
 * carry no surrounding whitespace (they are tokens like `push`, `pull_request`,
 * `message.created`), so trimming can only remove accidental padding.
 *
 * Exported so the PATCH path applies the identical normalization: the finding
 * is precisely that the two write paths must agree.
 */
export function normalizeEventTypes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_EVENT_TYPE_LENGTH) continue;
    out.push(trimmed);
    if (out.length >= MAX_EVENT_TYPES) break;
  }
  return out;
}

/** LOW-1: single-value counterpart of {@link normalizeEventTypes}. `null` means "absent". */
export function normalizeEventType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // Trim before bounds-checking — same policy as normalizeEventTypes /
  // normalizeVerifyToken; an untrimmed scalar filter silently never matches.
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EVENT_TYPE_LENGTH) return null;
  return trimmed;
}

/**
 * Coerce an arbitrary stored/authored value into a session-key strategy an
 * ingress can evaluate; `null` when it is not one.
 *
 * THE single membership test for this vocabulary inside svc — the save path
 * ({@link buildConnectorWebhookExtraConfig}) and the Slack chat ingress
 * (`normalizeSessionKeyStrategy`) both route through it, so what may be STORED
 * and what may be HONOURED cannot drift apart. The vocabulary itself is
 * shared-dto's `SessionKeyStrategyENUM`, which the runner's chat-trigger config
 * schema and `WebhookTriggerConfigDTO` also validate against.
 *
 * Case-sensitive on purpose: the vocabulary is uppercase, so a lowercase value
 * is a config error and must surface as one rather than be repaired.
 */
export function toSessionKeyStrategy(raw: unknown): SessionKeyStrategyENUM | null {
  return typeof raw === 'string' && (Object.values(SessionKeyStrategyENUM) as string[]).includes(raw) ? (raw as SessionKeyStrategyENUM) : null;
}

/**
 * Does a delivery's resolved event type pass this trigger's event filter?
 *
 * ONE PLACE, because the vendor ingress controllers (GitHub, Zendesk) and the
 * generic Slack/ADP arm must not drift on what "no filter" means.
 *
 * The contract (ruling 2026-08-06) is ACCEPT-ALL WHEN UNFILTERED:
 *
 *  - `eventTypes` (ARRAY) is the primary key and the shape every connector
 *    webhook trigger is provisioned with. Non-empty → membership test. Absent
 *    or EMPTY → accept-all, the same semantics Slack and ADP have always had.
 *  - `eventType` (legacy single STRING) is honored as a one-element filter when
 *    the array carries no filter of its own.
 *
 * WHY THE LEGACY KEY IS CHECKED ON "ABSENT **OR EMPTY**", NOT "ABSENT"
 * -------------------------------------------------------------------
 * `buildConnectorWebhookExtraConfig` ALWAYS writes `eventTypes`, defaulting to
 * `[]`. So a row authored by the interim single-value UI (web `6d12c010`) is
 * `{ eventTypes: [], eventType: 'push' }` — `eventTypes` is present-but-empty,
 * never absent. Gating the legacy read on absence alone would therefore never
 * fire for any real row: the author's narrowed filter would be silently
 * discarded and every event would start the flow. That is precisely the
 * "control that silently does nothing" class the trigger security review
 * flagged as LOW-2, so the emptiness case must be part of the condition.
 *
 * Precedence is array-first: once the array carries entries, the legacy scalar
 * is stale authoring and is ignored rather than unioned in — a filter must
 * never end up WIDER than what the current UI shows.
 *
 * Signature verification is a separate and strictly earlier gate. This function
 * decides only which ALREADY-VERIFIED deliveries are interesting, and must
 * never be used to decide whether a request is authentic.
 */
export function matchesEventTypeFilter(config: Record<string, unknown> | null | undefined, payloadEventType: string): boolean {
  const selected = normalizeEventTypes(config?.[EVENT_TYPES_KEY]);
  if (selected.length > 0) return selected.includes(payloadEventType);

  const legacy = normalizeEventType(config?.[EVENT_TYPE_KEY]);
  if (legacy !== null) return legacy === payloadEventType;

  // No filter authored at all → accept every verified delivery.
  return true;
}

const MANIFEST_BY_ID = Object.fromEntries(ALL_MANIFESTS.map((m) => [m.componentId, m]));

/**
 * Whether the trigger accepts this verified event, by the filter that the runner asks as well
 * (D56, runner-130-02). `step` is the trigger's `data` in the version that would run: what its
 * author chose, not the copy in `Trigger.config`, which follows the draft. A filter that throws accepts.
 */
export function triggerAcceptsEvent(step: Record<string, unknown>, raw: unknown, headers: Record<string, string>): boolean {
  const accepts = eventFilterFor(typeof step['componentId'] === 'string' ? step['componentId'] : null);
  if (!accepts) return true;
  const graph = { nodes: [{ id: '', type: 'component', position: { x: 0, y: 0 }, data: step }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const settings = withDefaultInputs(graph, MANIFEST_BY_ID).nodes[0]?.data ?? step;
  try {
    return accepts({ settings, raw, headers: filterHeaders(headers) });
  } catch {
    return true;
  }
}

/** Whether the canvas offers event types for this trigger. Then its published step decides, not `Trigger.config`. */
export function selectsEventsOnCanvas(componentId: unknown): boolean {
  return typeof componentId === 'string' && MANIFEST_BY_ID[componentId]?.inputs?.some((input) => input.name === EVENT_TYPES_KEY) === true;
}

/**
 * Where the event types are that the author of a trigger selected: in its step of the published version,
 * since `Trigger.config` has those of the first draft (svc-1001-03). The canvas of Slack offers none, so there
 * they are what somebody set through the API, in `Trigger.config`.
 */
export function eventFilterSettings(publishedStep: Record<string, unknown> | undefined, config: Record<string, unknown>): Record<string, unknown> {
  return publishedStep && selectsEventsOnCanvas(config['componentId']) ? publishedStep : config;
}

/** Vendors that name the type of an event in a header only, which they do not sign. */
const UNSIGNED_EVENT_TYPE_HEADERS: Readonly<Record<string, string>> = { 'shopify.shopify_events_trigger': 'x-shopify-topic' };

/**
 * The type of the event if the body does not say it, for vendors such as Shopify, which send the same order as
 * `orders/create` and as `orders/paid`. Empty for all others. Nobody signs it, so a type that is neither
 * offered nor selected counts as one and the same: who sends an event again gains one run for each type at most.
 */
export function unsignedEventTypeOf(publishedStep: Record<string, unknown>, headers: Record<string, string>): string {
  const componentId = typeof publishedStep['componentId'] === 'string' ? publishedStep['componentId'] : '';
  const header = Object.hasOwn(UNSIGNED_EVENT_TYPE_HEADERS, componentId) ? UNSIGNED_EVENT_TYPE_HEADERS[componentId] : null;
  const type = header === null ? undefined : headers[header];
  if (type === undefined) return '';
  const input = MANIFEST_BY_ID[componentId]?.inputs?.find(({ name }) => name === EVENT_TYPES_KEY);
  const offered: readonly string[] = input && 'options' in input ? (input.options as readonly unknown[]).map(String) : [];
  return [...offered, ...normalizeEventTypes(publishedStep[EVENT_TYPES_KEY])].includes(type) ? type : 'another type';
}

/** What a verified event is, as that filter sees it. Null for a trigger that has none. */
export function eventTypeOf(componentId: unknown, raw: unknown, headers: Record<string, string>): string | null {
  try {
    return eventNamesOf(typeof componentId === 'string' ? componentId : null, raw, filterHeaders(headers)).join(', ') || null;
  } catch {
    return null;
  }
}

/**
 * Connector webhook triggers whose vendor delivers a top-level JSON **ARRAY**.
 *
 * The ingress rejects array bodies for everything else (W16): a flow graph
 * expects a JSON object at the trigger vertex's `inputs.body`, and having every
 * connector defend against non-object bodies is worse than rejecting them once.
 * That rule is right for the 18 vendors that send an object, and wrong for the
 * ones that batch — HubSpot POSTs `[{…}, {…}]` for app webhook subscriptions,
 * so under the blanket rule every legitimate delivery would pass signature
 * verification and then 400. A trigger that cannot fire is exactly the class
 * HIGH-1 was raised for, so the exception is declared rather than the trigger
 * shipped broken.
 *
 * DECLARED PER componentId, NOT INFERRED. Accepting an array whenever one shows
 * up would relax the rule for every trigger at once, including the ones whose
 * vendor never sends arrays. Membership here is a statement about a documented
 * vendor payload shape, and it should be added only with that documentation in
 * hand.
 *
 * The W16 DoS reasoning is unaffected: `cfg.maxBodyBytes` (1MB by default) is
 * enforced BEFORE the body is parsed, so the array is bounded by the same cap
 * that bounds an object — this widens the accepted SHAPE, never the size.
 */
export const ARRAY_BODY_WEBHOOK_TRIGGERS: ReadonlySet<string> = new Set(['hubspot.hubspot_events_trigger']);

/** True when this trigger's vendor delivers a top-level JSON array. */
export function allowsArrayBody(componentId: unknown): boolean {
  return typeof componentId === 'string' && ARRAY_BODY_WEBHOOK_TRIGGERS.has(componentId);
}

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
    ...buildConnectorWebhookSignatureConfig(spec),
    // Empty array means "all events" — the same default the hand-written Slack
    // and ADP arms applied. LOW-1: element-type-checked and length-capped so
    // this path agrees with the class-validated PATCH path.
    [EVENT_TYPES_KEY]: normalizeEventTypes(nodeData[EVENT_TYPES_KEY]),
  };

  // Single-event filter: only written when the canvas actually authored one, so
  // triggers using the array shape keep a config byte-identical to before.
  const single = normalizeEventType(nodeData[EVENT_TYPE_KEY]);
  if (single !== null) {
    extraConfig[EVENT_TYPE_KEY] = single;
  }

  // Chat session scoping: same "only when authored" rule, and here it is
  // load-bearing rather than merely tidy. Writing this key unconditionally would
  // put it on EVERY connector webhook trigger, and a legacy chat row is
  // recognised at ingress by its presence — a `slack_events_trigger` carrying it
  // would be routed down the chat branch and handed a ChatInbound payload its
  // component cannot read. (Rows provisioned from here also carry `componentId`,
  // which the ingress prefers precisely because it cannot be reached this way.)
  //
  // Absent is a MEANINGFUL state, not a gap: the runner's chat-trigger schema
  // declares `.default('THREAD')` and the ingress reads absent as THREAD, so a
  // chat trigger saved without an explicit choice behaves correctly. Writing a
  // default here would only add a key the author never chose. An unrecognised
  // value is dropped rather than rejected, matching `normalizeEventTypes` — a
  // bad filter must never abort a flow save. The PATCH path is stricter (the
  // DTO `@IsEnum`s and 400s) because there the client is naming a value and
  // deserves to be told it is not one.
  const sessionKeyStrategy = toSessionKeyStrategy(nodeData[SESSION_KEY_STRATEGY_KEY]);
  if (sessionKeyStrategy !== null) {
    extraConfig[SESSION_KEY_STRATEGY_KEY] = sessionKeyStrategy;
  }

  return extraConfig;
}

/**
 * The config keys a connector-managed trigger derives from THIS TABLE rather
 * than from the client.
 *
 * Two consumers, one authority:
 *  - MED-2: `TriggerCrudService.update` refuses a client PATCH that would
 *    change any of these on a connector row (the `signatureStrategy: NONE`
 *    downgrade being the dangerous one).
 *  - MED-4: `TriggerSyncService.rebuildForFlow` reconciles exactly these keys
 *    on every flow save, so a corrected override entry reaches rows that were
 *    provisioned before the correction.
 *
 * `signingSecretRefId` and {@link SIGNING_SECRET_SUPPLIED_KEY} are deliberately
 * NOT in this set: the reconcile must never rotate or invalidate a working
 * trigger's stored secret.
 */
export const CONNECTOR_MANAGED_SIGNATURE_KEYS = ['signatureStrategy', 'signatureHeader', 'timestampHeader', 'replayWindowSeconds', 'vendor', SECRET_PROVENANCE_KEY] as const;

/**
 * The authoritative signature slice for one connector trigger.
 *
 * A key ABSENT from the returned object means "this vendor does not override
 * the platform default" — NOT "the key must be absent from the stored config".
 * Resolve it with {@link resolveConnectorManagedValue} before comparing:
 * `createForVertex` spreads `DEFAULT_WEBHOOK_TRIGGER_CONFIG` into every
 * persisted config, so `replayWindowSeconds: 300` legitimately sits on every
 * connector row even though no table entry declares it.
 *
 * Omitting keys here (rather than restating the defaults) is what keeps a
 * platform-default trigger's provisioning config byte-identical to what it
 * produced before `replayWindowSeconds` / `secretProvenance` existed.
 */
export function buildConnectorWebhookSignatureConfig(spec: ConnectorWebhookTriggerSpec): Record<string, unknown> {
  return {
    signatureStrategy: spec.signature.signatureStrategy,
    signatureHeader: spec.signature.signatureHeader,
    timestampHeader: spec.signature.timestampHeader,
    vendor: spec.vendor,
    // Only written when the vendor overrides it, so triggers on the platform
    // default keep a config byte-identical to what they produced before.
    ...(spec.signature.replayWindowSeconds !== undefined ? { replayWindowSeconds: spec.signature.replayWindowSeconds } : {}),
    // Same rule: PLATFORM_MINTED is the default and is left implicit.
    ...(spec.signature.secretProvenance === SecretProvenanceENUM.VENDOR_MINTED ? { [SECRET_PROVENANCE_KEY]: SecretProvenanceENUM.VENDOR_MINTED } : {}),
  };
}

/**
 * The value a connector-managed key must hold on a provisioned trigger.
 *
 * Three-way resolution, and getting it wrong in either direction is a real bug:
 *  1. the table declares it        → that value wins;
 *  2. the table is silent but the platform has a default for the key
 *     (`replayWindowSeconds`, which `createForVertex` spreads onto every row)
 *     → the platform default is the authoritative value, NOT "absent";
 *  3. neither declares it (`secretProvenance` on a platform-minted vendor)
 *     → `undefined`, meaning the key must genuinely be absent.
 *
 * Shared by the MED-2 patch guard and the MED-4 reconcile so the two can never
 * disagree about what "in sync with the table" means.
 */
export function resolveConnectorManagedValue(desiredSignature: Record<string, unknown>, key: string): unknown {
  if (key in desiredSignature) return desiredSignature[key];
  return (DEFAULT_WEBHOOK_TRIGGER_CONFIG as unknown as Record<string, unknown>)[key];
}

/**
 * True when this trigger's signing secret is the VENDOR's to mint, so svc must
 * NOT generate one.
 *
 * Reads the persisted config (not the table) on purpose: the stored value is
 * what ingress and the intake path must agree on, and it is reconciled from
 * the table on every flow save.
 */
export function isVendorMintedConfig(config: Record<string, unknown> | null | undefined): boolean {
  return config?.[SECRET_PROVENANCE_KEY] === SecretProvenanceENUM.VENDOR_MINTED;
}

/** Triggers whose vendor sends its secret in an unsigned request, by the only field of that request. */
const HANDSHAKE_TOKEN_FIELD: ReadonlyMap<string, string> = new Map([['notion.notion_webhook_trigger', 'verification_token']]);

/**
 * The token of a handshake, or `null` when the request is none. The body must hold that field and
 * nothing else, and the token must pass the rules of `SetTriggerSigningSecretDTO`.
 */
export function handshakeTokenOf(componentId: unknown, body: Record<string, unknown> | null): string | null {
  const field = typeof componentId === 'string' ? HANDSHAKE_TOKEN_FIELD.get(componentId) : undefined;
  if (!field || !body || Object.keys(body).length !== 1) return null;
  const token = body[field];
  return typeof token === 'string' && /^[\x21-\x7e]{16,512}$/.test(token) ? token : null;
}

/** Whether the supplied secret has not verified a request yet. It can be a wrong one, such as the token of a stranger. */
export function awaitsProof({ config, lastTriggeredAt }: Pick<Trigger, 'config' | 'lastTriggeredAt'>): boolean {
  const proven = config?.[SIGNING_SECRET_PROVEN_KEY];
  // Without the mark the secret is older than the mark: then a run says that it was right.
  return proven === undefined ? !lastTriggeredAt : proven !== true;
}

/** Whether a handshake is kept and shown: until a secret that was supplied has verified a request, never after (svc-1006-04). */
export const takesHandshake = (trigger: Pick<Trigger, 'config' | 'lastTriggeredAt'>): boolean =>
  HANDSHAKE_TOKEN_FIELD.has(String(trigger.config?.componentId)) && isVendorMintedConfig(trigger.config) && (awaitsVendorSecret(trigger.config) || awaitsProof(trigger));

/**
 * True when this trigger is VENDOR_MINTED and no operator has supplied the
 * vendor's secret yet — the fail-closed "not verifying" state.
 *
 * This is the exact predicate the UI prompts on. Its SQL form (both fields
 * live in the `config` jsonb already returned by GET/LIST) is:
 *
 * ```sql
 * SELECT * FROM triggers
 *  WHERE "organizationId" = $1
 *    AND config->>'secretProvenance' = 'VENDOR_MINTED'
 *    AND (config->>'signingSecretSupplied') IS DISTINCT FROM 'true';
 * ```
 */
export function awaitsVendorSecret(config: Record<string, unknown> | null | undefined): boolean {
  return isVendorMintedConfig(config) && config?.[SIGNING_SECRET_SUPPLIED_KEY] !== true;
}
