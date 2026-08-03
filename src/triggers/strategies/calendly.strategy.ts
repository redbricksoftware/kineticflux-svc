import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { TsV1HmacStrategy } from './tsV1Hmac.strategy.js';

/**
 * Calendly webhook signature verification.
 *
 * Scheme (Calendly "Webhook Signatures"):
 *
 *   Calendly-Webhook-Signature: t=1719921600,v1=8f2d…c1a9
 *
 *   signed_content = `${t}.${rawBody}`
 *   expected       = hex HMAC-SHA256(signed_content, subscriptionSigningKey)
 *
 * Grammar, signed payload, algorithm and encoding are byte-identical to
 * Stripe's, which is why both extend {@link TsV1HmacStrategy}. Two real
 * differences, both expressed as configuration rather than code:
 *
 * - Header name (`Calendly-Webhook-Signature`), set in the connector override
 *   table.
 * - Tolerance: Calendly documents ~3 minutes, tighter than Stripe's 5. The
 *   trigger is provisioned with `replayWindowSeconds: 180` so the tighter
 *   window is the persisted, operator-visible value rather than a constant
 *   buried here; this class's 180 default only applies if that config is
 *   missing or nonsensical.
 *
 * Calendly emits exactly one `v1`; the base class's multi-candidate handling is
 * inert here but harmless, and costs nothing to keep uniform.
 */
@Injectable()
export class CalendlySignatureStrategy extends TsV1HmacStrategy {
  readonly id = SignatureStrategyENUM.CALENDLY_V1;
  protected readonly defaultToleranceSeconds = 180;
  protected readonly toleranceEnvVar = 'KF_CALENDLY_WEBHOOK_TOLERANCE_SECONDS';
}
