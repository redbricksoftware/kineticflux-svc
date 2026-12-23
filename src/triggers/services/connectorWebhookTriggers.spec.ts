import { SessionKeyStrategyENUM, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import {
  ARRAY_BODY_WEBHOOK_TRIGGERS,
  CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES,
  CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS,
  CONNECTOR_WEBHOOK_TRIGGER_INDEX,
  DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE,
  MAX_EVENT_TYPES,
  MAX_EVENT_TYPE_LENGTH,
  SESSION_KEY_STRATEGY_KEY,
  SecretProvenanceENUM,
  allowsArrayBody,
  awaitsVendorSecret,
  takesHandshake,
  buildConnectorWebhookExtraConfig,
  buildConnectorWebhookSignatureConfig,
  buildConnectorWebhookTriggerIndex,
  isVendorMintedConfig,
  matchesEventTypeFilter,
  normalizeEventType,
  normalizeEventTypes,
  toSessionKeyStrategy,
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

    // The provisioning half of 2026-08-12-slackchatprov-1-1. The chat trigger
    // shipped without `webhookSignature`, so it never entered this index and
    // TriggerSyncService never provisioned a Trigger row or a signing secret for
    // it — the row its ingress keys on could only come from a direct DB write.
    // Also a stale-runner-pin guard: this fails if svc's pin predates the flag.
    it('includes the Slack CHAT trigger — it is provisioned by the same manifest-driven path', () => {
      const spec = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get('slack.slack_chat_trigger');
      expect(spec).toBeDefined();
      expect(spec!.vendor).toBe('slack');
      // Verified by the same controller as slack_events_trigger, which
      // implements Slack's v0 scheme itself — so the signature trio is the
      // platform default, and the entry exists only to declare provenance.
      expect(spec!.signature).toEqual({ ...DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE, secretProvenance: SecretProvenanceENUM.VENDOR_MINTED });
    });

    it('classifies BOTH Slack triggers identically — one vendor secret, one controller', () => {
      expect(CONNECTOR_WEBHOOK_TRIGGER_INDEX.get('slack.slack_chat_trigger')!.signature).toEqual(CONNECTOR_WEBHOOK_TRIGGER_INDEX.get('slack.slack_events_trigger')!.signature);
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
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      });
    });

    it('clickup reuses HMAC_SHA256_HEX with its own header — byte-identical to Linear, so no new class', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('clickup.clickup_events_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256_HEX,
        signatureHeader: 'X-Signature',
        timestampHeader: null,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      });
    });

    it('hubspot uses HUBSPOT_V3 and DOES gate on a timestamp header (it is inside the signed message)', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('hubspot.hubspot_events_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.HUBSPOT_V3,
        signatureHeader: 'X-HubSpot-Signature-v3',
        timestampHeader: 'X-HubSpot-Request-Timestamp',
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      });
    });

    it('intercom uses HMAC_SHA1 over X-Hub-Signature with NO timestamp gate', () => {
      // `created_at` in the envelope is body data, not an authenticated header,
      // so it must never be wired as timestampHeader.
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('intercom.intercom_events_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA1,
        signatureHeader: 'X-Hub-Signature',
        timestampHeader: null,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      });
    });

    it('notion reuses HMAC_SHA256 with its own header, no timestamp', () => {
      expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get('notion.notion_webhook_trigger')).toEqual({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Notion-Signature',
        timestampHeader: null,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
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
    // ClickUp is now PRESENT. It was deliberately absent through T-B because
    // its webhook-create API never accepts a caller-supplied secret (always
    // vendor-minted, revealed once) and svc had no way to store the vendor's
    // value. HIGH-1's intake path (`secretProvenance: VENDOR_MINTED` +
    // `PUT …/signing-secret`) closed that, and the Wave-2 batch shipped the
    // runner-side trigger — the two preconditions the old note named.
    const EXPECTED_OVERRIDE_IDS = [
      'adp.adp_trigger',
      'airtable.airtable_webhook_trigger',
      'calendly.calendly_events_trigger',
      'clickup.clickup_events_trigger',
      'gitlab.gitlab_webhook_trigger',
      'hubspot.hubspot_events_trigger',
      'intercom.intercom_events_trigger',
      'jira.jira_webhook_trigger',
      'linear.linear_webhook_trigger',
      'monday.monday_webhook_trigger',
      'notion.notion_webhook_trigger',
      'shopify.shopify_events_trigger',
      // Both Slack triggers carry an entry ONLY to declare secretProvenance —
      // their signature fields restate the platform default because
      // SlackEventsTriggerController implements Slack's v0 scheme itself and
      // never reads signatureStrategy.
      'slack.slack_chat_trigger',
      'slack.slack_events_trigger',
      'stripe.stripe_events_trigger',
      'typeform.typeform_webhook_trigger',
      'whatsapp.whatsapp_messages_trigger',
      'zendesk.zendesk_events_trigger',
      'zoom.zoom_events_trigger',
    ];

    it('carries exactly the vendors whose native scheme the default cannot express', () => {
      expect([...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.keys()].sort()).toEqual([...EXPECTED_OVERRIDE_IDS].sort());
    });

    it('keeps override entries in ALPHABETICAL insertion order — enforces the map doc comment (connectorweb-1-2)', () => {
      // Distinct from the sorted-set comparison above: this pins the ACTUAL
      // insertion order, so a new override appended out of place reds the build.
      // That is what delivers the "parallel batches touch different line ranges
      // and merge cleanly" property the map's header comment promises — the
      // comment used to claim alphabetical order the map did not actually keep.
      const keys = [...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.keys()];
      expect(keys).toEqual([...keys].sort());
    });

    it('never restates the platform default — an override exists only to differ from it', () => {
      // Differ in AT LEAST ONE field: a vendor may reuse the default STRATEGY
      // with its own header (notion reuses HMAC_SHA256 under
      // X-Notion-Signature) — what an override may never be is dead weight,
      // i.e. identical to the default in EVERY field it could declare.
      //
      // The trio is not the whole entry. Both Slack triggers restate it
      // verbatim — their controller implements Slack's v0 scheme itself and
      // never reads `signatureStrategy` — and earn their place purely by
      // declaring `secretProvenance`, which the trio comparison cannot see.
      // Asserting on the trio ALONE would have rejected a legitimate entry.
      // Compares the WHOLE spec, so an entry declaring only `secretProvenance`
      // or only `replayWindowSeconds` on top of the default trio still counts
      // as differing.
      for (const [id, spec] of CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES) {
        expect({ id, spec }).not.toEqual({ id, spec: { ...DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE } });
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

  // ─── HIGH-1: who mints the signing secret ───────────────────────────────

  describe('secretProvenance (HIGH-1)', () => {
    /**
     * The vendors that generate the signing secret themselves and expose no
     * way for a caller to supply one. Provisioning a platform-minted secret
     * for these produced two one-way generators that could never agree, so
     * every legitimate delivery 401'd.
     *
     * Evidence per vendor is in the override entry's comment; the short form:
     *   stripe   — `whsec_…` returned by Stripe when the endpoint is created
     *   shopify  — the app's client secret, issued at app creation
     *   zoom     — the app's "Secret Token", generated on the Feature page
     *   airtable — `macSecretBase64`, returned once by the webhook-create call
     *   notion   — `verification_token`, delivered in the handshake payload
     *   monday   — the App Signing Secret from the monday app config
     *   linear   — minted by the console UI operators actually use (ruling 2026-08-03)
     *   clickup  — `webhook.secret`, returned once by the webhook-create call
     *   hubspot  — the app's client secret, issued at app creation
     *   intercom — the app's `client_secret` from its Basic Info page
     */
    const VENDOR_MINTED_IDS = [
      'airtable.airtable_webhook_trigger',
      'clickup.clickup_events_trigger',
      'hubspot.hubspot_events_trigger',
      'intercom.intercom_events_trigger',
      'linear.linear_webhook_trigger',
      'monday.monday_webhook_trigger',
      'notion.notion_webhook_trigger',
      'shopify.shopify_events_trigger',
      // Slack generates the Signing Secret on App → Basic Information → App
      // Credentials; it is regenerate-only, with no API or field that accepts a
      // caller-supplied value. Both Slack triggers verify with that one secret.
      'slack.slack_chat_trigger',
      'slack.slack_events_trigger',
      'stripe.stripe_events_trigger',
      // Meta generates the App Secret on App Settings → Basic and the
      // app-subscription call takes no secret parameter.
      'whatsapp.whatsapp_messages_trigger',
      'zendesk.zendesk_events_trigger',
      'zoom.zoom_events_trigger',
    ];

    it('marks exactly the vendors that mint their own secret', () => {
      const declared = [...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.entries()].filter(([, spec]) => spec.secretProvenance === SecretProvenanceENUM.VENDOR_MINTED).map(([id]) => id);
      expect(declared.sort()).toEqual([...VENDOR_MINTED_IDS].sort());
    });

    it('leaves the caller-supplied vendors platform-minted (adp, calendly, gitlab, jira, typeform)', () => {
      // These five accept a secret WE choose in their webhook config, so the
      // server-minted reveal-once contract works for them unchanged. Flipping
      // one to VENDOR_MINTED would break a working trigger, so it is asserted
      // rather than left implicit. NOTE: linear moved to VENDOR_MINTED
      // (orchestrator ruling 2026-08-03) — its API accepts a secret but the
      // console UI, which is how operators actually create these, mints one.
      for (const id of ['adp.adp_trigger', 'calendly.calendly_events_trigger', 'gitlab.gitlab_webhook_trigger', 'jira.jira_webhook_trigger', 'typeform.typeform_webhook_trigger']) {
        expect({ id, provenance: CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get(id)?.secretProvenance }).toEqual({ id, provenance: undefined });
      }
    });

    it('defaults to platform-minted — a trigger that declares nothing keeps todays behavior', () => {
      expect(DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE.secretProvenance).toBeUndefined();
      const spec = buildConnectorWebhookTriggerIndex([{ componentId: 'acmecorp.acme_events_trigger', vendor: 'acmecorp', webhookSignature: true }]).get('acmecorp.acme_events_trigger');
      expect(isVendorMintedConfig(buildConnectorWebhookSignatureConfig(spec!))).toBe(false);
    });

    it('writes secretProvenance into the provisioning config for a VENDOR_MINTED vendor', () => {
      const stripe = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get('stripe.stripe_events_trigger');
      expect(stripe).toBeDefined();
      const cfg = buildConnectorWebhookExtraConfig(stripe!, {});
      expect(cfg['secretProvenance']).toBe(SecretProvenanceENUM.VENDOR_MINTED);
      // The strategy stays the vendor's real one — the unconfigured state is
      // expressed by the ABSENT secret, never by weakening verification.
      expect(cfg['signatureStrategy']).toBe(SignatureStrategyENUM.STRIPE_V1);
    });

    it('omits secretProvenance entirely for a platform-minted vendor (config stays byte-identical)', () => {
      const gitlab = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get('gitlab.gitlab_webhook_trigger');
      expect(Object.keys(buildConnectorWebhookExtraConfig(gitlab!, {}))).not.toContain('secretProvenance');
    });

    it('all six VENDOR_MINTED entries keep a real verification strategy — none is NONE', () => {
      for (const id of VENDOR_MINTED_IDS) {
        expect({ id, strategy: CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.get(id)?.signatureStrategy }).not.toEqual({ id, strategy: SignatureStrategyENUM.NONE });
      }
    });

    describe('takesHandshake (svc-1006-04)', () => {
      const notion = { componentId: 'notion.notion_webhook_trigger', secretProvenance: 'VENDOR_MINTED' };
      it.each([
        ['without a secret', notion, null, true],
        ['with one that has verified nothing', { ...notion, signingSecretSupplied: true, signingSecretProven: false }, new Date(), true],
        ['with one that has verified a request', { ...notion, signingSecretSupplied: true, signingSecretProven: true }, null, false],
        ['with one from before the mark, and a run', { ...notion, signingSecretSupplied: true }, new Date(), false],
        ['with one from before the mark, and no run', { ...notion, signingSecretSupplied: true }, null, true],
        ['of a vendor that sends none', { ...notion, componentId: 'stripe.stripe_events_trigger' }, null, false],
      ])('a trigger %s', (_name, config, lastTriggeredAt, expected) => {
        expect(takesHandshake({ config, lastTriggeredAt })).toBe(expected);
      });
    });

    describe('awaitsVendorSecret — the fail-closed predicate the UI prompts on', () => {
      const VENDOR = { secretProvenance: SecretProvenanceENUM.VENDOR_MINTED };

      it('is true for a VENDOR_MINTED trigger with no supplied secret', () => {
        expect(awaitsVendorSecret(VENDOR)).toBe(true);
      });

      it('is false once the operator has supplied it', () => {
        expect(awaitsVendorSecret({ ...VENDOR, signingSecretSupplied: true })).toBe(false);
      });

      it('is NOT satisfied by a truthy-but-wrong marker (string "true" from a hand-edited jsonb)', () => {
        expect(awaitsVendorSecret({ ...VENDOR, signingSecretSupplied: 'true' })).toBe(true);
      });

      it('is false for every platform-minted shape (absent key, explicit PLATFORM_MINTED, null config)', () => {
        expect(awaitsVendorSecret({})).toBe(false);
        expect(awaitsVendorSecret({ secretProvenance: SecretProvenanceENUM.PLATFORM_MINTED })).toBe(false);
        expect(awaitsVendorSecret(null)).toBe(false);
        expect(awaitsVendorSecret(undefined)).toBe(false);
      });

      it('does not treat an arbitrary provenance string as vendor-minted', () => {
        expect(isVendorMintedConfig({ secretProvenance: 'VENDOR' })).toBe(false);
        expect(isVendorMintedConfig({ secretProvenance: true })).toBe(false);
      });
    });
  });

  // ─── LOW-1: bounded, type-checked canvas event filters ──────────────────

  describe('event-filter normalization (LOW-1)', () => {
    const spec = { componentId: 'acmecorp.acme_events_trigger', vendor: 'acmecorp', signature: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE };

    it('drops non-string elements — only Array.isArray was checked before', () => {
      expect(normalizeEventTypes(['ok', 42, null, undefined, { a: 1 }, ['nested'], true, 'fine'])).toEqual(['ok', 'fine']);
    });

    it('caps the array length', () => {
      const huge = Array.from({ length: MAX_EVENT_TYPES + 500 }, (_, i) => `evt.${i}`);
      expect(normalizeEventTypes(huge)).toHaveLength(MAX_EVENT_TYPES);
    });

    it('drops empty and over-long elements', () => {
      expect(normalizeEventTypes(['', 'a'.repeat(MAX_EVENT_TYPE_LENGTH), 'b'.repeat(MAX_EVENT_TYPE_LENGTH + 1)])).toEqual(['a'.repeat(MAX_EVENT_TYPE_LENGTH)]);
    });

    it('treats a non-array as "all events" rather than throwing', () => {
      for (const raw of [undefined, null, 'push', 42, { 0: 'push', length: 1 }]) {
        expect(normalizeEventTypes(raw)).toEqual([]);
      }
    });

    it('the flow-save path applies the cap and the type check (this is the path that bypassed class-validator)', () => {
      const cfg = buildConnectorWebhookExtraConfig(spec, {
        eventTypes: [...Array.from({ length: MAX_EVENT_TYPES + 10 }, (_, i) => `evt.${i}`), 99, null],
      });
      const stored = cfg['eventTypes'] as unknown[];
      expect(stored).toHaveLength(MAX_EVENT_TYPES);
      expect(stored.every((v) => typeof v === 'string')).toBe(true);
    });

    it('the single-value eventType is capped too', () => {
      expect(normalizeEventType('a'.repeat(MAX_EVENT_TYPE_LENGTH))).toBe('a'.repeat(MAX_EVENT_TYPE_LENGTH));
      expect(normalizeEventType('a'.repeat(MAX_EVENT_TYPE_LENGTH + 1))).toBeNull();
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec, { eventType: 'x'.repeat(MAX_EVENT_TYPE_LENGTH + 1) }))).not.toContain('eventType');
    });

    it('REGRESSION — an ordinary filter list is carried through untouched', () => {
      expect(normalizeEventTypes(['push', 'merge_request', 'issue'])).toEqual(['push', 'merge_request', 'issue']);
      expect(buildConnectorWebhookExtraConfig(spec, { eventTypes: ['push'] })['eventTypes']).toEqual(['push']);
    });

    // ── connectorweb-1-3: trim event-filter whitespace so it can't silently miss ──
    it('TRIMS surrounding whitespace so an authored " push" matches the vendor "push"', () => {
      // matchesEventTypeFilter is a strict includes/=== against the vendor's
      // whitespace-free token, so an untrimmed authored filter would silently
      // never match — a control that does nothing. Trim on the SAVE side fixes it.
      expect(normalizeEventTypes([' push', 'pull_request ', '  issues.opened  '])).toEqual(['push', 'pull_request', 'issues.opened']);
      expect(normalizeEventType('  ticket.created ')).toBe('ticket.created');
      // End-to-end through the filter itself:
      expect(matchesEventTypeFilter({ eventTypes: [' push'] }, 'push')).toBe(true);
      expect(matchesEventTypeFilter({ eventType: ' push ' }, 'push')).toBe(true);
      // And the flow-save path (the one that bypassed class-validator) trims too:
      expect(buildConnectorWebhookExtraConfig(spec, { eventTypes: [' push'] })['eventTypes']).toEqual(['push']);
    });

    it('drops an all-whitespace filter entry (blank after trim) rather than persisting a dead value', () => {
      expect(normalizeEventTypes([' push', '   ', '\t\n'])).toEqual(['push']);
      expect(normalizeEventType('    ')).toBeNull();
      // A lone all-whitespace entry leaves no filter → accept-all, never a
      // filter that matches nothing.
      expect(matchesEventTypeFilter({ eventTypes: ['   '] }, 'anything')).toBe(true);
    });

    it('bounds the token AFTER trimming — surrounding padding does not count toward the cap', () => {
      // Mirrors normalizeVerifyToken: trim, then bounds-check the trimmed value.
      const maxToken = 'a'.repeat(MAX_EVENT_TYPE_LENGTH);
      expect(normalizeEventTypes([`  ${maxToken}  `])).toEqual([maxToken]);
      expect(normalizeEventType(`  ${maxToken}  `)).toBe(maxToken);
    });
  });

  // ─── Chat session scoping (2026-08-12-slackchatprov-1-1) ─────────────────

  describe('sessionKeyStrategy — the key the flow-save path never copied', () => {
    const spec = { componentId: 'slack.slack_chat_trigger', vendor: 'slack', signature: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE };

    it.each(Object.values(SessionKeyStrategyENUM))('carries an authored %s through to the stored config', (strategy) => {
      expect(buildConnectorWebhookExtraConfig(spec, { [SESSION_KEY_STRATEGY_KEY]: strategy })[SESSION_KEY_STRATEGY_KEY]).toBe(strategy);
    });

    // Absent is meaningful, not a gap: the runner schema defaults to THREAD and
    // the ingress reads absent as THREAD. Writing a default here would store a
    // choice the author never made.
    it('omits the key entirely when the canvas authored nothing', () => {
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec, {}))).not.toContain(SESSION_KEY_STRATEGY_KEY);
    });

    // Load-bearing, not tidiness: a `slack_events_trigger` row carrying this key
    // is what the legacy ingress fallback reads as "this is a chat trigger", and
    // it would then be handed a ChatInbound payload its component cannot read.
    it('never invents the key for a non-chat connector trigger', () => {
      const events = { componentId: 'slack.slack_events_trigger', vendor: 'slack', signature: DEFAULT_CONNECTOR_WEBHOOK_SIGNATURE };
      expect(Object.keys(buildConnectorWebhookExtraConfig(events, { eventTypes: ['app_mention'] }))).not.toContain(SESSION_KEY_STRATEGY_KEY);
    });

    it.each([
      ['the removed CUSTOM member', 'CUSTOM'],
      ['an unrecognised value', 'PER_MOON_PHASE'],
      ['a lowercase value — the vocabulary is case-sensitive', 'thread'],
      ['a non-string', 42],
      ['null', null],
    ])('drops %s rather than aborting the flow save', (_label, raw) => {
      expect(Object.keys(buildConnectorWebhookExtraConfig(spec, { [SESSION_KEY_STRATEGY_KEY]: raw }))).not.toContain(SESSION_KEY_STRATEGY_KEY);
    });

    it('toSessionKeyStrategy is the one membership test the save path and the ingress share', () => {
      for (const strategy of Object.values(SessionKeyStrategyENUM)) {
        expect(toSessionKeyStrategy(strategy)).toBe(strategy);
      }
      for (const raw of ['CUSTOM', 'thread', '', 42, null, undefined, {}, ['THREAD']]) {
        expect(toSessionKeyStrategy(raw)).toBeNull();
      }
    });
  });

  // ─── Accept-all event filtering (ruling 2026-08-06) ──────────────────────

  describe('matchesEventTypeFilter — accept-all when unfiltered', () => {
    it('accepts everything when the config carries no filter at all', () => {
      expect(matchesEventTypeFilter({}, 'push')).toBe(true);
      expect(matchesEventTypeFilter(null, 'push')).toBe(true);
      expect(matchesEventTypeFilter(undefined, 'anything.at.all')).toBe(true);
    });

    it('accepts everything when eventTypes is an EMPTY array (the provisioned default)', () => {
      // `buildConnectorWebhookExtraConfig` always writes this key, so `[]` —
      // not absence — is the real "no filter" shape on every provisioned row.
      expect(matchesEventTypeFilter({ eventTypes: [] }, 'push')).toBe(true);
      expect(matchesEventTypeFilter({ eventTypes: [] }, 'pull_request.opened')).toBe(true);
    });

    it('filters by membership when eventTypes is non-empty', () => {
      const cfg = { eventTypes: ['push', 'pull_request.opened'] };
      expect(matchesEventTypeFilter(cfg, 'push')).toBe(true);
      expect(matchesEventTypeFilter(cfg, 'pull_request.opened')).toBe(true);
      expect(matchesEventTypeFilter(cfg, 'issues.closed')).toBe(false);
    });

    it('honors a legacy single eventType when eventTypes is PRESENT BUT EMPTY', () => {
      // The shape web `6d12c010` actually produces: `{ eventTypes: [], eventType: 'push' }`.
      // Gating the legacy read on ABSENCE alone would silently discard this
      // author's filter and fire the flow on every event.
      const cfg = { eventTypes: [], eventType: 'push' };
      expect(matchesEventTypeFilter(cfg, 'push')).toBe(true);
      expect(matchesEventTypeFilter(cfg, 'issues.closed')).toBe(false);
    });

    it('honors a legacy single eventType when eventTypes is absent entirely', () => {
      expect(matchesEventTypeFilter({ eventType: 'ticket.created' }, 'ticket.created')).toBe(true);
      expect(matchesEventTypeFilter({ eventType: 'ticket.created' }, 'comment.created')).toBe(false);
    });

    it('is ARRAY-FIRST — a stale legacy scalar never widens a live array filter', () => {
      // Once the multiselect writes entries, the leftover scalar is stale
      // authoring. Unioning it in would make the effective filter WIDER than
      // what the UI shows the author.
      const cfg = { eventTypes: ['issues.closed'], eventType: 'push' };
      expect(matchesEventTypeFilter(cfg, 'issues.closed')).toBe(true);
      expect(matchesEventTypeFilter(cfg, 'push')).toBe(false);
    });

    it('ignores malformed filter values rather than failing open on a match', () => {
      // Non-string members are dropped by `normalizeEventTypes`; a filter that
      // normalizes to nothing is "no filter", not "match everything by accident".
      expect(matchesEventTypeFilter({ eventTypes: [42, null] }, 'push')).toBe(true);
      expect(matchesEventTypeFilter({ eventTypes: ['push', 42] }, 'push')).toBe(true);
      expect(matchesEventTypeFilter({ eventTypes: ['push', 42] }, 'issues.closed')).toBe(false);
      expect(matchesEventTypeFilter({ eventType: 123 }, 'push')).toBe(true);
    });
  });

  // ── Array-carrying vendors (ARRAY_BODY_WEBHOOK_TRIGGERS) ────────────────────
  describe('array-body exception', () => {
    it('declares exactly the componentIds whose vendor batches into a top-level array', () => {
      // One line per vendor, with the documented payload shape in the set's
      // docblock. HubSpot is the only one today; adding another is a statement
      // about that vendor's documented delivery, not a convenience.
      expect([...ARRAY_BODY_WEBHOOK_TRIGGERS].sort()).toEqual(['hubspot.hubspot_events_trigger']);
    });

    it('allowsArrayBody is true only for a declared id', () => {
      expect(allowsArrayBody('hubspot.hubspot_events_trigger')).toBe(true);
      expect(allowsArrayBody('stripe.stripe_events_trigger')).toBe(false);
      expect(allowsArrayBody('generic.webhook_trigger')).toBe(false);
    });

    it('allowsArrayBody is false for every non-string componentId (a config with no id must not opt in)', () => {
      for (const value of [undefined, null, '', 42, {}, ['hubspot.hubspot_events_trigger']]) {
        expect(allowsArrayBody(value)).toBe(false);
      }
    });

    it('every declared id is a real override-table entry, so the exception cannot outlive its trigger', () => {
      for (const id of ARRAY_BODY_WEBHOOK_TRIGGERS) {
        expect(CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.has(id)).toBe(true);
      }
    });
  });
});
