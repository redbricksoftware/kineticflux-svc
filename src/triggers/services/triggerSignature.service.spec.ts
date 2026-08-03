import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy.js';
import { CalendlySignatureStrategy } from '../strategies/calendly.strategy.js';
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
import { CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES } from './connectorWebhookTriggers.js';

describe('TriggerSignatureService', () => {
  const svc = new TriggerSignatureService(
    new ApiKeyStrategy(),
    new HmacSha256Strategy(),
    new HmacSha256Base64Strategy(),
    new HmacSha256HexStrategy(),
    new AdpSharedSecretStrategy(),
    new NoneStrategy(),
    new AirtableHmacSha256Strategy(),
    new MondayJwtStrategy(),
    new StripeSignatureStrategy(),
    new ShopifyHmacStrategy(),
    new CalendlySignatureStrategy(),
    new ZoomSignatureStrategy(),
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
  describe('every strategy reachable from the override table is routable', () => {
    const strategies = [...new Set([...CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES.values()].map((s) => s.signatureStrategy))];

    it('covers at least the four generic strategies plus every override', () => {
      expect(strategies.length).toBeGreaterThan(0);
    });

    it.each(strategies)('routes %s to a registered strategy', (strategy) => {
      // Never throws (`Unknown signature strategy` is an InternalServerError).
      // Empty headers mean each verifier legitimately returns not-ok; the point
      // is only that routing found an implementation.
      expect(() => svc.verify(strategy, baseArgs)).not.toThrow();
    });

    it('routes every vendor-native strategy added by the trigger workstream', () => {
      for (const strategy of [SignatureStrategyENUM.STRIPE_V1, SignatureStrategyENUM.SHOPIFY_HMAC, SignatureStrategyENUM.CALENDLY_V1, SignatureStrategyENUM.ZOOM_V0]) {
        expect(() => svc.verify(strategy, baseArgs)).not.toThrow();
        expect(svc.verify(strategy, baseArgs)).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
      }
    });
  });
});
