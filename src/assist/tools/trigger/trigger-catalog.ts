import { TriggerKindENUM } from '@kineticflux/shared-dto';

// Supported trigger components Assist can list/add. Webhook-first; SCHEDULE is now
// supported via generic.schedule_trigger. QUEUE/POLLING are enum-declared in shared-dto
// but the runtime can't fire them yet, so they are intentionally absent — Assist must
// never add a trigger that won't run.
// The componentId strings MUST match runner's trigger manifests, which are keyed
// `${vendor}.${componentName}` (see runner manifestOf) — e.g. the ADP trigger
// (vendor 'adp', componentName 'adp_trigger') has manifest componentId
// `adp.adp_trigger`, NOT the bare `adp_trigger`. node.data.componentId stores the
// SAME dotted id whether the trigger is added from the palette or by Assist, so the
// bare slugs used here previously silently filtered ADP/Slack out of list_triggers/
// add_trigger/generate_flow (the agent then fell back to an extra generic webhook).
// svc TriggerSyncService keys on these same dotted ids — keep the two lists in sync.
export const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
export const SCHEDULE_TRIGGER_COMPONENT_ID = 'generic.schedule_trigger';

export const TRIGGER_KIND_BY_COMPONENT_ID: Readonly<Record<string, TriggerKindENUM>> = {
  [WEBHOOK_TRIGGER_COMPONENT_ID]: TriggerKindENUM.WEBHOOK,
  'generic.manual_trigger': TriggerKindENUM.MANUAL,
  [SCHEDULE_TRIGGER_COMPONENT_ID]: TriggerKindENUM.SCHEDULE,
  'slack.slack_events_trigger': TriggerKindENUM.WEBHOOK,
  'adp.adp_trigger': TriggerKindENUM.WEBHOOK,
  // Callable/sub-flow/MCP-tool entry point: invoked on demand (API, parent flow, agent)
  // with typed inputs — no scheduler/webhook. MANUAL is the on-demand kind (mirrors
  // generic.manual_trigger). Needed so list_triggers/add_trigger/generate_flow can place it.
  'generic.flow_input_trigger': TriggerKindENUM.MANUAL,

  // ── Pre-T6, caught BY T6's drift test (see trigger-catalog.spec.ts) ──────
  // These two shipped in runner (with `webhookSignature: true`, full
  // svc-side HMAC verification, and complete aiSystemPromptNotes — no known
  // gaps of any kind) BEFORE the T-A/T-B/T-C batches below, but were never
  // added here. The drift test added for T6 is a general sweep, not scoped
  // to the 11 new triggers — it immediately flagged these two as the exact
  // silent-omission failure mode T6 exists to close, so they are fixed
  // alongside rather than left broken with a dishonest "documented
  // exclusion" (neither has any functional gap to document).
  'github.github_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'zendesk.zendesk_events_trigger': TriggerKindENUM.WEBHOOK,

  // ── T6: trigger batches T-A/T-B/T-C (runner pin 6c378d1a) ────────────────
  // All 11 carry `webhookSignature: true` in their runner manifest and are
  // fully wired svc-side (connectorWebhookTriggers.ts signature overrides +
  // Trigger-row provisioning) — but that wiring is independent of THIS
  // catalog. Without an entry here, list_triggers/add_trigger/generate_flow
  // silently never offer the trigger (SILENT failure mode — no error, no
  // log, Assist just falls back to a generic webhook). 9 of the 11 are
  // added below; 2 (monday, zoom) are DELIBERATELY EXCLUDED — see the
  // `EXCLUDED FROM CATALOG` block beneath this map for why. See
  // trigger-catalog.spec.ts's drift test: it fails the build if a future
  // webhookSignature-flagged manifest lands without either a catalog entry
  // or an addition to that test's documented-exclusions list.
  'stripe.stripe_events_trigger': TriggerKindENUM.WEBHOOK,
  'shopify.shopify_events_trigger': TriggerKindENUM.WEBHOOK,
  'calendly.calendly_events_trigger': TriggerKindENUM.WEBHOOK,
  'jira.jira_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'typeform.typeform_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'linear.linear_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'airtable.airtable_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'notion.notion_webhook_trigger': TriggerKindENUM.WEBHOOK,
  'gitlab.gitlab_webhook_trigger': TriggerKindENUM.WEBHOOK,

  // ── Wave-2 trigger tail (hubspot / intercom / clickup) ───────────────────
  // Added WITH the triggers rather than after them: the drift test only fires
  // once svc's runner pin carries the manifests, and T6 exists because "add
  // the catalog entry later" is the silent failure mode. All three verify a
  // real vendor signature (HUBSPOT_V3, HMAC_SHA1, HMAC_SHA256_HEX) and are
  // VENDOR_MINTED, i.e. the operator pastes the vendor's secret through
  // `PUT …/triggers/:triggerId/signing-secret` — the same shipped, working
  // shape stripe/shopify already have in this map, not a delivery gap.
  'hubspot.hubspot_events_trigger': TriggerKindENUM.WEBHOOK,
  'intercom.intercom_events_trigger': TriggerKindENUM.WEBHOOK,
  'clickup.clickup_events_trigger': TriggerKindENUM.WEBHOOK,
  // ── Wave-2 G2 (WhatsApp Business) ────────────────────────────────────────
  // Included, not excluded, because BOTH halves of Meta's handshake are
  // answerable: deliveries verify through HMAC_SHA256 on X-Hub-Signature-256,
  // and the subscription-creating GET (`hub.mode=subscribe`) is answered by the
  // ingress's verification arm via the trigger's `verificationChallenge`. That
  // is the exact gap the monday/zoom exclusions below are waiting on — this
  // trigger does not have it, so offering it through Assist is honest.
  'whatsapp.whatsapp_messages_trigger': TriggerKindENUM.WEBHOOK,

  // ── Slack chat (2026-08-12-slackchatprov-1-1) ────────────────────────────
  // Added WITH the runner pin that first flags it `webhookSignature: true`,
  // per T6's rule that "add the catalog entry later" is the silent failure
  // mode. Included rather than excluded because it has no delivery gap: it is
  // verified by the same controller and the same Slack v0 signature as
  // `slack.slack_events_trigger`, answers Slack's url_verification handshake
  // through that controller, and is VENDOR_MINTED — the operator pastes
  // Slack's own Signing Secret through `PUT …/triggers/:triggerId/signing-secret`,
  // the identical shipped shape stripe/shopify/whatsapp already have here.
  //
  // It is a distinct entry rather than a substitute for the events trigger:
  // this one seeds a ChatInbound payload (text/sender/sessionId/channelRef) and
  // scopes conversation memory, which is what a reply-in-thread bot needs; the
  // events trigger emits the raw Slack event and is right for notification-style
  // flows. Both are offered so Assist can pick per intent.
  'slack.slack_chat_trigger': TriggerKindENUM.WEBHOOK,

  // ── monday.com (MONDAY-OAUTH-APP-CREDENTIAL) ─────────────────────────────
  // Promoted OUT of the exclusion block below: both of the blockers recorded
  // there are now closed, so there is no delivery gap left to document.
  //   (1) The `create_webhook` challenge — closed earlier by the runner
  //       challenge registry (`mondayChallengeResponse`, marked
  //       `requiresVerifiedSignature: false`), which the ingress consults
  //       BEFORE signature verification, so the subscription can be created.
  //   (2) Unsigned deliveries — closed HERE. monday only JWT-signs webhooks it
  //       considers app-created, which needs an app/OAuth token rather than the
  //       personal API token the API_KEY arm stores. MONDAY_OAUTH2 supplies
  //       exactly that, and a subscription created through an OAuth connection
  //       delivers a JWT that `MondayJwtStrategy` verifies.
  // The connection must be made through the monday OAuth flow — a flow armed on
  // an API_KEY connection still receives unsigned deliveries and is rejected
  // fail-closed. That prerequisite is stated in the trigger's own
  // aiSystemPromptNotes, which is the surface this bare map cannot express.
  'monday.monday_webhook_trigger': TriggerKindENUM.WEBHOOK,
};

// ── EXCLUDED FROM CATALOG (documented, tested — see trigger-catalog.spec.ts) ──
//
// This map has no per-entry caveat/disabled field — it is a bare
// componentId → kind lookup, and every list_triggers/add_trigger result for
// an id present here reads as "fully supported" to both the LLM and the
// end user. Offering a trigger through Assist that cannot actually deliver
// verified events is worse than omitting it (the user believes the flow is
// armed when it silently never fires), so a trigger with an unresolved
// end-to-end delivery gap is EXCLUDED rather than added with a caveat this
// map cannot express.
//
//   - monday.monday_webhook_trigger: PROMOTED to a real entry above
//     (MONDAY-OAUTH-APP-CREDENTIAL). Both blockers that kept it here are
//     closed — the `create_webhook` challenge by the runner challenge
//     registry, and unsigned deliveries by the MONDAY_OAUTH2 credential.
//     Kept as a breadcrumb only; see the entry above for the current state.
//
//   - zoom.zoom_events_trigger: Zoom's marketplace "Validate" step (which
//     some app types require to pass before they can publish/activate)
//     POSTs an `endpoint.url_validation` challenge and requires an echoed
//     `{plainToken, encryptedToken}` body within 3s; svc's generic ingress
//     cannot produce that response, so validation fails for any app type
//     that gates on it. Unlike monday, event delivery + signature
//     verification (ZOOM_V0) DO work today for app types that don't gate
//     publish on the Validate click — but (a) this map has no field to
//     surface that nuance to the LLM/user, and (b) zoom's own
//     aiSystemPromptNotes does NOT mention the gap either (unlike monday's),
//     so there is no warning anywhere in the Assist path. Offering it here
//     risks Assist arming a flow the user believes is live but that never
//     receives an event. Revisit once the generic ingress gets a
//     response-shaping seam (same architecture decision needed for
//     monday's challenge-echo) or zoom's aiSystemPromptNotes is amended to
//     carry the caveat explicitly.
//
// The remaining exclusion is tracked by trigger-catalog.spec.ts's drift test —
// if it ships a fix that closes the gap, remove it from that test's
// DOCUMENTED_EXCLUSIONS set (which will make the test fail until a real
// entry is added above), not just from this comment. That is exactly the
// sequence monday just went through.

export const TRIGGER_COMPONENT_IDS: readonly string[] = Object.keys(TRIGGER_KIND_BY_COMPONENT_ID);

export function isTriggerComponentId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(TRIGGER_KIND_BY_COMPONENT_ID, id);
}
