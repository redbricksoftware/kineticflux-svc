import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy.js';
import { CalendlySignatureStrategy } from '../strategies/calendly.strategy.js';
import { HmacSha1Strategy } from '../strategies/hmacSha1.strategy.js';
import { HmacSha256Strategy } from '../strategies/hmacSha256.strategy.js';
import { HmacSha256Base64Strategy } from '../strategies/hmacSha256Base64.strategy.js';
import { HmacSha256HexStrategy } from '../strategies/hmacSha256Hex.strategy.js';
import { NoneStrategy } from '../strategies/none.strategy.js';
import { AirtableHmacSha256Strategy } from '../strategies/airtableHmacSha256.strategy.js';
import { MondayJwtStrategy } from '../strategies/mondayJwt.strategy.js';
import { TriggerSignatureService } from './triggerSignature.service.js';

import { ShopifyHmacStrategy } from '../strategies/shopify.strategy.js';
import { StripeSignatureStrategy } from '../strategies/stripe.strategy.js';
import { ZoomSignatureStrategy } from '../strategies/zoom.strategy.js';
import { HubSpotV3SignatureStrategy } from '../strategies/hubspotV3.strategy.js';
import { CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES } from './connectorWebhookTriggers.js';

describe('TriggerSignatureService', () => {
  const svc = new TriggerSignatureService(
    new ApiKeyStrategy(),
    new HmacSha256Strategy(),
    new HmacSha256Base64Strategy(),
    new HmacSha256HexStrategy(),
    new HmacSha1Strategy(),
    new AdpSharedSecretStrategy(),
    new NoneStrategy(),
    new AirtableHmacSha256Strategy(),
    new MondayJwtStrategy(),
    new StripeSignatureStrategy(),
    new ShopifyHmacStrategy(),
    new CalendlySignatureStrategy(),
    new ZoomSignatureStrategy(),
    new HubSpotV3SignatureStrategy(),
  );
  const baseArgs = {
    secret: 'x',
    rawBody: Buffer.from(''),
    headers: {},
    timestampHeader: null,
    replayWindowSeconds: 300,
    signatureHeader: 'X-Kf-Signature',
  };

  it('routes NONE to NoneStrategy', () => {
    expect(svc.verify(SignatureStrategyENUM.NONE, baseArgs)).toEqual({ ok: true, reason: 'NO_SIGNATURE_STRATEGY' });
  });

  it('routes API_KEY to ApiKeyStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.API_KEY, {
      ...baseArgs,
      signatureHeader: 'X-Api-Key',
      headers: { 'x-api-key': 'x' },
    });
    expect(result).toEqual({ ok: true });
  });

  it('routes HMAC_SHA256 to HmacSha256Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HMAC_SHA256, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes ADP_SHARED_SECRET to AdpSharedSecretStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.ADP_SHARED_SECRET, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes AIRTABLE_HMAC_SHA256 to AirtableHmacSha256Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.AIRTABLE_HMAC_SHA256, {
      ...baseArgs,
      signatureHeader: 'X-Airtable-Content-MAC',
      headers: { 'x-airtable-content-mac': 'hmac-sha256=wrong' },
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes MONDAY_JWT to MondayJwtStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.MONDAY_JWT, {
      ...baseArgs,
      signatureHeader: 'Authorization',
      headers: { authorization: 'not-a-jwt' },
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes HMAC_SHA256_BASE64 to HmacSha256Base64Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HMAC_SHA256_BASE64, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes HMAC_SHA256_HEX to HmacSha256HexStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HMAC_SHA256_HEX, baseArgs);
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes HMAC_SHA1 to HmacSha1Strategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HMAC_SHA1, { ...baseArgs, signatureHeader: 'X-Hub-Signature', headers: { 'x-hub-signature': 'sha1=wrong' } });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('routes HUBSPOT_V3 to HubSpotV3SignatureStrategy', () => {
    const result = svc.verify(SignatureStrategyENUM.HUBSPOT_V3, {
      ...baseArgs,
      signatureHeader: 'X-HubSpot-Signature-v3',
      timestampHeader: 'X-HubSpot-Request-Timestamp',
      headers: { 'x-hubspot-signature-v3': 'wrong', 'x-hubspot-request-timestamp': String(Date.now()) },
      expectedAudience: 'https://api.example.com/webhooks/f/t',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('throws on unknown strategy', () => {
    expect(() => svc.verify('UNKNOWN' as SignatureStrategyENUM, baseArgs)).toThrow();
  });

  // ─── The routing invariant that actually breaks production ────────────────
  //
  // Adding an entry to CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES while forgetting
  // the triggers.module.ts provider (or the constructor injection here) does
  // not fail any type check — it fails at ingress with a 500 "Unknown
  // signature strategy", i.e. only once a real vendor webhook arrives. This
  // closes that gap at build time.
  //
  // LOW-3 (2026-08-03 security review): the source of members is
  // `SignatureStrategyENUM` itself, NOT the override table. The override table
  // is only ONE of the two ways a member reaches `TriggerSignatureService.verify`
  // — the other is `PATCH .../triggers/:id` with `{"config":{"signatureStrategy":…}}`,
  // whose `@IsEnum(SignatureStrategyENUM)` accepts every member of the enum
  // including one that has no registered class. Scoping the sweep to the
  // override table therefore let a newly-added enum member ship green and 500
  // on the first real delivery. Iterating the enum makes the missing provider a
  // failing suite instead.
  describe('every SignatureStrategyENUM member is routable', () => {
    const strategies = Object.values(SignatureStrategyENUM);

    it('sweeps the whole enum, not just the override table', () => {
      // Negative control on the sweep itself: if this list ever narrows to the
      // override table's members the assertion below stops being a superset
      // check and the suite quietly loses its reach.
      const fromOverrideTable = new Set([...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.values()].map((s) => s.signatureStrategy));
      expect(strategies.length).toBeGreaterThan(0);
      for (const overridden of fromOverrideTable) {
        expect(strategies).toContain(overridden);
      }
      expect(strategies.length).toBeGreaterThanOrEqual(fromOverrideTable.size);
    });

    it.each(strategies)('routes %s to a registered strategy', (strategy) => {
      // Never throws (`Unknown signature strategy` is an InternalServerError).
      // Empty headers mean each verifier legitimately returns not-ok; the point
      // is only that routing found an implementation.
      expect(() => svc.verify(strategy, baseArgs)).not.toThrow();
    });

    it('routes every vendor-native strategy added by the trigger workstream', () => {
      for (const strategy of [SignatureStrategyENUM.STRIPE_V1, SignatureStrategyENUM.SHOPIFY_HMAC, SignatureStrategyENUM.CALENDLY_V1, SignatureStrategyENUM.ZOOM_V0, SignatureStrategyENUM.HMAC_SHA1, SignatureStrategyENUM.HUBSPOT_V3]) {
        expect(() => svc.verify(strategy, baseArgs)).not.toThrow();
        expect(svc.verify(strategy, baseArgs)).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
      }
    });
  });
});
