import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { TRIGGER_KIND_BY_COMPONENT_ID, TRIGGER_COMPONENT_IDS, WEBHOOK_TRIGGER_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';

describe('trigger-catalog', () => {
  it('maps the supported trigger components to kinds', () => {
    expect(TRIGGER_KIND_BY_COMPONENT_ID[WEBHOOK_TRIGGER_COMPONENT_ID]).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.manual_trigger']).toBe('MANUAL');
    // Connector triggers are keyed by their DOTTED manifest id (vendor.componentName),
    // which is what node.data.componentId stores — NOT the bare componentName. The bare
    // slugs never matched a real graph node, so Assist filtered ADP/Slack out and fell
    // back to an extra generic webhook (and TriggerSyncService never provisioned them).
    expect(TRIGGER_KIND_BY_COMPONENT_ID['slack.slack_events_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['adp.adp_trigger']).toBe('WEBHOOK');
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.schedule_trigger']).toBe('SCHEDULE');
    // Regression guard: the bare componentName must NOT be a key (it is not a real
    // manifest id and would silently never match a stored node).
    expect(TRIGGER_KIND_BY_COMPONENT_ID['adp_trigger']).toBeUndefined();
    expect(TRIGGER_KIND_BY_COMPONENT_ID['slack_events_trigger']).toBeUndefined();
  });
  it('every catalog key is a dotted manifest id (vendor.componentName)', () => {
    for (const id of TRIGGER_COMPONENT_IDS) {
      expect(id).toMatch(/^[a-z0-9_]+\.[a-z0-9_]+$/);
    }
  });
  it('TRIGGER_COMPONENT_IDS lists exactly the mapped keys', () => {
    expect([...TRIGGER_COMPONENT_IDS].sort()).toEqual(Object.keys(TRIGGER_KIND_BY_COMPONENT_ID).sort());
  });
  it('isTriggerComponentId accepts supported, rejects others (incl. unsupported declared kinds)', () => {
    expect(isTriggerComponentId(WEBHOOK_TRIGGER_COMPONENT_ID)).toBe(true);
    expect(isTriggerComponentId('kineticflux.http_request')).toBe(false);
    expect(isTriggerComponentId('generic.schedule_trigger')).toBe(true);
    expect(isTriggerComponentId('generic.queue_trigger')).toBe(false); // QUEUE still deferred
  });
  it('includes generic.flow_input_trigger as a MANUAL-kind callable trigger', () => {
    expect(TRIGGER_KIND_BY_COMPONENT_ID['generic.flow_input_trigger']).toBe('MANUAL');
    expect(isTriggerComponentId('generic.flow_input_trigger')).toBe(true);
    expect(TRIGGER_COMPONENT_IDS).toContain('generic.flow_input_trigger');
  });
});

// ─── Drift guard: catalog vs. pinned-runner webhookSignature manifests ─────
//
// T6 (2026-08-03): registering 11 new webhook triggers by hand in this file
// was a SILENT failure mode when skipped — no error anywhere, Assist just
// never offered the trigger. This test makes the omission LOUD: every
// manifest in the pinned runner that carries `webhookSignature: true`
// (svc's OWN signal for "this is a connector-scoped webhook trigger that
// needs signing-secret provisioning", already relied on by
// `connectorWebhookTriggers.ts`'s `buildConnectorWebhookTriggerIndex`) must
// either have a `TRIGGER_KIND_BY_COMPONENT_ID` entry OR appear in
// `DOCUMENTED_EXCLUSIONS` below with a reason. A future trigger batch that
// lands a manifest but forgets this file now fails CI instead of shipping
// a silently-incomplete Assist catalog.
describe('trigger-catalog vs. pinned-runner manifest drift', () => {
  /** Minimal manifest shape the drift check actually reads. */
  type ManifestLike = { componentId: string; webhookSignature?: boolean };

  // Kept in sync with the "EXCLUDED FROM CATALOG" comment block in
  // trigger-catalog.ts — see that block for the full reasoning on each
  // entry. If a fix lands that closes one of these gaps (e.g. the generic
  // ingress gets a response-shaping seam for challenge/validation echoes),
  // remove it from BOTH places and add a real TRIGGER_KIND_BY_COMPONENT_ID
  // entry — do not just delete it from here, which would silently disable
  // the drift guard's coverage of that id without re-enabling the trigger.
  const DOCUMENTED_EXCLUSIONS: ReadonlySet<string> = new Set<string>([
    // monday.monday_webhook_trigger was here until MONDAY-OAUTH-APP-CREDENTIAL
    // closed its second blocker (the first, the create_webhook challenge-echo,
    // was closed earlier by the runner challenge registry). It now has a real
    // TRIGGER_KIND_BY_COMPONENT_ID entry, which is what the "still real"
    // assertion below requires of anything left in this set.
    // zoom's marketplace "Validate" step is unanswerable by the generic
    // ingress for app types that gate publish on it, and neither this
    // catalog nor zoom's own aiSystemPromptNotes can surface that caveat to
    // the LLM/user today — excluded rather than offered with no warning.
    'zoom.zoom_events_trigger',
  ]);

  const flaggedComponentIds = (): string[] =>
    (ALL_MANIFESTS as ReadonlyArray<ManifestLike>)
      .filter((m) => m.webhookSignature === true)
      .map((m) => m.componentId)
      // generic.webhook_trigger is signature-flagged but is the bare
      // fallback webhook, not a connector-vendor trigger — it already has
      // its own catalog entry (WEBHOOK_TRIGGER_COMPONENT_ID) via a
      // different code path and is intentionally not part of this sweep.
      .filter((id) => id !== WEBHOOK_TRIGGER_COMPONENT_ID);

  it('every webhookSignature manifest has a catalog entry or a documented exclusion', () => {
    const missing = flaggedComponentIds().filter((id) => !isTriggerComponentId(id) && !DOCUMENTED_EXCLUSIONS.has(id));
    expect(missing).toEqual([]);
  });

  it('the documented exclusions are still real (flagged in the pinned runner, still absent from the catalog)', () => {
    const flagged = new Set(flaggedComponentIds());
    for (const id of DOCUMENTED_EXCLUSIONS) {
      // Stale-exclusion guard: if a manifest is renamed/removed, catches the
      // exclusion entry pointing at nothing.
      expect(flagged.has(id)).toBe(true);
      // If this ever becomes a real catalog entry, the exclusion list must
      // be updated too (see the comment above) rather than left stale.
      expect(isTriggerComponentId(id)).toBe(false);
    }
  });

  it('sanity: the T6 batch is actually present in the pinned runner (catches a stale runner pin)', () => {
    const flagged = new Set(flaggedComponentIds());
    for (const id of [
      'stripe.stripe_events_trigger',
      'shopify.shopify_events_trigger',
      'calendly.calendly_events_trigger',
      'jira.jira_webhook_trigger',
      'typeform.typeform_webhook_trigger',
      'linear.linear_webhook_trigger',
      'airtable.airtable_webhook_trigger',
      'notion.notion_webhook_trigger',
      'gitlab.gitlab_webhook_trigger',
    ]) {
      expect(flagged.has(id)).toBe(true);
      expect(isTriggerComponentId(id)).toBe(true);
    }
  });
});
