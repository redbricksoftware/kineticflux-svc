import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import {
  CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES,
  CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS,
  CONNECTOR_WEBHOOK_TRIGGER_INDEX,
  DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE,
  buildConnectorWebhookExtraConfig,
  buildConnectorWebhookTriggerIndex,
} from './connectorWebhookTriggers.js';

/** Minimal manifest shape the index derivation actually reads. */
type ManifestLike = { componentId: string; vendor: string; webhookSignature?: boolean };

describe('connectorWebhookTriggers — manifest-driven index', () => {
  // ─── Live derivation against the pinned runner ──────────────────────────

  describe('live index (pinned runner manifests)', () => {
    it('includes ADP and Slack event triggers (catches a stale runner pin)', () => {
      expect(CONNECTOR_WEBHOOK_TRIGGER_INDEX.has('adp.adp_trigger')).toBe(true);
      expect(CONNECTOR_WEBHOOK_TRIGGER_INDEX.has('slack.slack_events_trigger')).toBe(true);
    });

    it('excludes the generic webhook trigger (it uses the requireSignature toggle path)', () => {
      expect(CONNECTOR_WEBHOOK_TRIGGER_INDEX.has('generic.webhook_trigger')).toBe(false);
    });

    it('every member declares webhookSignature in its manifest', () => {
      for (const id of CONNECTOR_WEBHOOK_TRIGGER_INDEX.keys()) {
        expect(ALL_MANIFESTS.find((m) => m.componentId === id)?.webhookSignature).toBe(true);
      }
    });

    it('CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS is exactly the index key set (cannot drift)', () => {
      expect([...CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS].sort()).toEqual([...CONNECTOR_WEBHOOK_TRIGGER_INDEX.keys()].sort());
    });
  });

  // ─── Zero-edit extensibility, proven on a manifest that does not exist ───
  //
  // The whole point of the refactor: a webhook trigger nobody has written yet
  // must provision correctly with no change to this file, to
  // triggerSync.service.ts, or to any per-vendor table. The only honest way to
  // assert that is to feed the derivation a manifest that is not in the repo.

  describe('a hypothetical new webhook trigger needs zero code edits', () => {
    const FABRICATED: ManifestLike = {
      componentId: 'acmecorp.acme_events_trigger',
      vendor: 'acmecorp',
      webhookSignature: true,
    };

    it('is picked up by the index with the default signature scheme', () => {
      const index = buildConnectorWebhookTriggerIndex([FABRICATED]);

      expect(index.get('acmecorp.acme_events_trigger')).toEqual({
        componentId: 'acmecorp.acme_events_trigger',
        vendor: 'acmecorp',
        signature: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE,
      });
    });

    it('produces a complete provisioning config from its manifest alone', () => {
      const spec = buildConnectorWebhookTriggerIndex([FABRICATED]).get('acmecorp.acme_events_trigger');
      expect(spec).toBeDefined();

      expect(buildConnectorWebhookExtraConfig(spec!, {})).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Kf-Signature',
        timestampHeader: 'X-Kf-Timestamp',
        vendor: 'acmecorp',
        eventTypes: [],
      });
    });

    it('carries its canvas event filters through — array shape', () => {
      const spec = buildConnectorWebhookTriggerIndex([FABRICATED]).get('acmecorp.acme_events_trigger');
      const cfg = buildConnectorWebhookExtraConfig(spec!, { eventTypes: ['thing.created', 'thing.updated'] });
      expect(cfg['eventTypes']).toEqual(['thing.created', 'thing.updated']);
    });

    it('carries its canvas event filter through — single-value shape (GitHub/Zendesk config style)', () => {
      const spec = buildConnectorWebhookTriggerIndex([FABRICATED]).get('acmecorp.acme_events_trigger');
      const cfg = buildConnectorWebhookExtraConfig(spec!, { eventType: 'thing.created' });
      expect(cfg['eventType']).toBe('thing.created');
    });

    it('omits eventType entirely when the canvas authored none', () => {
      const spec = buildConnectorWebhookTriggerIndex([FABRICATED]).get('acmecorp.acme_events_trigger');
      // Not `undefined` — absent. Array-shaped triggers must keep a config
      // byte-identical to the pre-refactor hand-written arms.
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec!, {}))).not.toContain('eventType');
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec!, { eventType: '' }))).not.toContain('eventType');
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec!, { eventType: 42 }))).not.toContain('eventType');
    });

    it('is NOT picked up when the manifest omits webhookSignature (the GitHub/Zendesk bug)', () => {
      const unflagged: ManifestLike = { componentId: 'acmecorp.acme_events_trigger', vendor: 'acmecorp' };
      expect(buildConnectorWebhookTriggerIndex([unflagged]).size).toBe(0);
    });

    it('honours a novel signature scheme via one override entry — the only per-vendor edit left', () => {
      // Mirrors what a Stripe/Shopify-style strategy addition looks like: an
      // entry in CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES, nothing else.
      const spec = {
        componentId: 'acmecorp.acme_events_trigger',
        vendor: 'acmecorp',
        signature: { signatureStrategy: SignatureStrategyENUM.API_KEY, signatureHeader: 'X-Acme-Token', timestampHeader: null },
      };
      expect(buildConnectorWebhookExtraConfig(spec, {})).toMatchObject({
        signatureStrategy: SignatureStrategyENUM.API_KEY,
        signatureHeader: 'X-Acme-Token',
        timestampHeader: null,
      });
    });
  });

  // ─── Override table ─────────────────────────────────────────────────────

  describe('signature overrides', () => {
    it('airtable uses AIRTABLE_HMAC_SHA256 with its own header, no timestamp', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('airtable.airtable_webhook_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.AIRTABLE_HMAC_SHA256,
        signatureHeader: 'X-Airtable-Content-MAC',
        timestampHeader: null,
      });
    });

    it('gitlab reuses API_KEY with its own header, no timestamp', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('gitlab.gitlab_webhook_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.API_KEY,
        signatureHeader: 'X-Gitlab-Token',
        timestampHeader: null,
      });
    });

    it('monday uses MONDAY_JWT over the Authorization header, no timestamp', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('monday.monday_webhook_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.MONDAY_JWT,
        signatureHeader: 'Authorization',
        timestampHeader: null,
      });
    });

    it('notion reuses HMAC_SHA256 with its own header, no timestamp', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('notion.notion_webhook_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Notion-Signature',
        timestampHeader: null,
      });
    });

    // Kept alphabetical, one line per vendor, mirroring the map itself — a
    // parallel trigger batch adding an override adds exactly one line here.
    //
    // NOTE: this is deliberately a pure table assertion with NO manifest
    // lookup. An override entry lands in svc BEFORE svc's runner pin carries
    // the matching trigger manifest, so asserting "every override id is in
    // CONNECTOR_WEBHOOK_TRIGGER_INDEX" would red-build the whole repo for the
    // window between the two merges. The override is simply inert until the
    // pin bumps.
    const EXPECTED_OVERRIDE_IDS = ['adp.adp_trigger', 'airtable.airtable_webhook_trigger', 'calendly.calendly_events_trigger', 'gitlab.gitlab_webhook_trigger', 'monday.monday_webhook_trigger', 'notion.notion_webhook_trigger', 'shopify.shopify_events_trigger', 'stripe.stripe_events_trigger', 'zoom.zoom_events_trigger'];

    it('carries exactly the vendors whose native scheme the default cannot express', () => {
      expect([...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.keys()].sort()).toEqual([...EXPECTED_OVERRIDE_IDS].sort());
    });

    it('never restates the platform default — an override exists only to differ from it', () => {
      // Differ in AT LEAST ONE field: a vendor may reuse the default STRATEGY
      // with its own header (notion reuses HMAC_SHA256 under
      // X-Notion-Signature) — what an override may never be is byte-identical
      // to the default trio, which would make it dead weight.
      for (const [id, spec] of CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES) {
        expect({
          id,
          trio: {
            signatureStrategy: spec.signatureStrategy,
            signatureHeader: spec.signatureHeader,
            timestampHeader: spec.timestampHeader,
          },
        }).not.toEqual({ id, trio: { ...DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE } });
      }
    });

    it('only sets replayWindowSeconds when it differs from the platform 300s default', () => {
      for (const [id, spec] of CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES) {
        if (spec.replayWindowSeconds === undefined) continue;
        expect({ id, window: spec.replayWindowSeconds }).not.toEqual({ id, window: 300 });
        expect(spec.replayWindowSeconds).toBeGreaterThan(0);
      }
    });

    it('writes a vendor-specific replayWindowSeconds into the provisioning config (Calendly: 180s)', () => {
      const calendly = CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('calendly.calendly_events_trigger');
      expect(calendly?.replayWindowSeconds).toBe(180);

      const cfg = buildConnectorWebhookExtraConfig({ componentId: 'calendly.calendly_events_trigger', vendor: 'calendly', signature: calendly! }, {});
      expect(cfg['replayWindowSeconds']).toBe(180);
      expect(cfg['signatureStrategy']).toBe(SignatureStrategyENUM.CALENDLY_V1);
      // Timestamp is inside the signature header for Calendly, so no separate
      // (and therefore unauthenticated) timestamp header is configured.
      expect(cfg['timestampHeader']).toBeNull();
    });

    it('omits replayWindowSeconds entirely for vendors on the platform default', () => {
      const stripe = CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('stripe.stripe_events_trigger');
      expect(stripe?.replayWindowSeconds).toBeUndefined();

      const cfg = buildConnectorWebhookExtraConfig({ componentId: 'stripe.stripe_events_trigger', vendor: 'stripe', signature: stripe! }, {});
      // Absent, not `undefined` — the persisted config must stay byte-identical
      // to what a default-scheme trigger produces.
      expect(Object.keys(cfg)).not.toContain('replayWindowSeconds');
    it('carries exactly the vendors whose native scheme diverges from the default (ADP + T-B: jira)', () => {
    it('carries exactly the vendors whose native scheme diverges from the default (ADP + T-B: jira, typeform)', () => {
    it('carries exactly the vendors whose native scheme diverges from the default (ADP + T-B: jira, linear, typeform)', () => {
      // NOTE: this is a known contention point — sibling trigger batches
      // (T-A, T-C) add their own entries to the same map in parallel worktrees.
      // A failure here after a rebase most likely means another batch landed
      // first; update the expected list rather than reverting their entries.
      //
      // ClickUp (T-B) is deliberately ABSENT: ClickUp's webhook-create API
      // never accepts a caller-supplied secret (always vendor-generated,
      // returned once in the create response), and svc's Trigger signing
      // secret is likewise always server-generated with no accept-a-custom-
      // value path (CreateTriggerDTO: "generated server-side... same contract
      // as langflow's per-flow API key reveal"). Two one-way generators can
      // never agree on a shared secret, so ClickUp's webhook trigger cannot
      // verify under this platform's contract — skipped, not shipped. See the
      // T-B batch report for the runner-side finding.
      expect([...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.keys()]).toEqual(['adp.adp_trigger', 'jira.jira_webhook_trigger', 'linear.linear_webhook_trigger', 'typeform.typeform_webhook_trigger']);
    });

    it('the default scheme matches the generic requireSignature=true toggle', () => {
      // configFromToggle(true) in triggerSync.service.ts produces exactly this.
      // If someone changes one and not the other, connector triggers and generic
      // signed webhooks silently diverge.
      expect(DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Kf-Signature',
        timestampHeader: 'X-Kf-Timestamp',
      });
    });

    it('an override wins over the default for its component id only', () => {
      const index = buildConnectorWebhookTriggerIndex([
        { componentId: 'adp.adp_trigger', vendor: 'adp', webhookSignature: true },
        { componentId: 'other.other_trigger', vendor: 'other', webhookSignature: true },
      ]);
      expect(index.get('adp.adp_trigger')?.signature.signatureStrategy).toBe(SignatureStrategyENUM.ADP_SHARED_SECRET);
      expect(index.get('other.other_trigger')?.signature.signatureStrategy).toBe(SignatureStrategyENUM.HMAC_SHA256);
    });
  });
});
