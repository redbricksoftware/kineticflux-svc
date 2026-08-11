import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from '../strategies/apiKey.strategy.js';
import { CalendlySignatureStrategy } from '../strategies/calendly.strategy.js';
import { HmacSha1Strategy } from '../strategies/hmacSha1.strategy.js';
import { HmacSha256Strategy } from '../strategies/hmacSha256.strategy.js';
import { HmacSha256Base64Strategy } from '../strategies/hmacSha256Base64.strategy.js';
import { HmacSha256HexStrategy } from '../strategies/hmacSha256Hex.strategy.js';
import { HubSpotV3SignatureStrategy } from '../strategies/hubspotV3.strategy.js';
import { NoneStrategy } from '../strategies/none.strategy.js';
import { AirtableHmacSha256Strategy } from '../strategies/airtableHmacSha256.strategy.js';
import { MondayJwtStrategy } from '../strategies/mondayJwt.strategy.js';
import { ShopifyHmacStrategy } from '../strategies/shopify.strategy.js';
import { StripeSignatureStrategy } from '../strategies/stripe.strategy.js';
import { ZoomSignatureStrategy } from '../strategies/zoom.strategy.js';
import type { SignatureStrategy, VerifyArgs, VerifyResult } from '../strategies/signatureStrategy.js';

/**
 * Routes a signature-strategy enum to its concrete verifier. New strategies
 * plug in by registering in the strategies map — no other call site changes.
 *
 * Registered today: the four generic strategies (API_KEY, HMAC_SHA256,
 * ADP_SHARED_SECRET, NONE) plus the vendor-native schemes added by the
 * connector-depth trigger workstream (STRIPE_V1, SHOPIFY_HMAC, CALENDLY_V1,
 * ZOOM_V0) and by its Wave-2 tail (HMAC_SHA1 for Intercom, HUBSPOT_V3).
 * A strategy that is in the enum but absent from this map produces a
 * 500 on ingress, so the map must stay exhaustive over every value that
 * `CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES` can persist.
 */
@Injectable()
export class TriggerSignatureService {
  private readonly byId: ReadonlyMap<SignatureStrategyENUM, SignatureStrategy>;

  constructor(
    private readonly apiKey: ApiKeyStrategy,
    private readonly hmac: HmacSha256Strategy,
    private readonly hmacBase64: HmacSha256Base64Strategy,
    private readonly hmacHex: HmacSha256HexStrategy,
    private readonly hmacSha1: HmacSha1Strategy,
    private readonly adp: AdpSharedSecretStrategy,
    private readonly none: NoneStrategy,
    private readonly airtableHmac: AirtableHmacSha256Strategy,
    private readonly mondayJwt: MondayJwtStrategy,
    private readonly stripe: StripeSignatureStrategy,
    private readonly shopify: ShopifyHmacStrategy,
    private readonly calendly: CalendlySignatureStrategy,
    private readonly zoom: ZoomSignatureStrategy,
    private readonly hubspot: HubSpotV3SignatureStrategy,
  ) {
    this.byId = new Map<SignatureStrategyENUM, SignatureStrategy>([
      [apiKey.id, apiKey],
      [hmac.id, hmac],
      [hmacBase64.id, hmacBase64],
      [hmacHex.id, hmacHex],
      [hmacSha1.id, hmacSha1],
      [adp.id, adp],
      [none.id, none],
      [airtableHmac.id, airtableHmac],
      [mondayJwt.id, mondayJwt],
      [stripe.id, stripe],
      [shopify.id, shopify],
      [calendly.id, calendly],
      [zoom.id, zoom],
      [hubspot.id, hubspot],
    ]);
  }

  verify(strategy: SignatureStrategyENUM, args: VerifyArgs): VerifyResult {
    const impl = this.byId.get(strategy);
    if (!impl) {
      throw new InternalServerErrorException(`Unknown signature strategy: ${strategy}`);
    }
    return impl.verify(args);
  }
}
