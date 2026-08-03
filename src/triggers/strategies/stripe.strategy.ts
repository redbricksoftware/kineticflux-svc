import { Injectable } from '@nestjs/common';
import { SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { TsV1HmacStrategy } from './tsV1Hmac.strategy.js';

/**
 * Stripe webhook signature verification.
 *
 * Scheme (docs.stripe.com/webhooks/signature, "Verify webhook signatures
 * manually"):
 *
 *   Stripe-Signature: t=1492774577,
 *                     v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd,
 *                     v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39
 *
 *   signed_payload = `${t}.${rawBody}`
 *   expected       = hex HMAC-SHA256(signed_payload, endpointSecret)   // whsec_…
 *
 * Two documented details the shared base class handles and that a naive
 * implementation gets wrong:
 *
 * 1. MULTIPLE `v1=` VALUES. Rolling an endpoint secret keeps the previous
 *    secret live for up to 24 hours, during which Stripe emits one signature
 *    per active secret. Stripe's own guidance is to compare the expected value
 *    against EACH received signature. Comparing only the first would break
 *    every rotation.
 * 2. `v0=` IS NOT A SIGNATURE TO CHECK. It is a legacy scheme; the parser
 *    ignores unknown scheme keys rather than treating them as candidates.
 *
 * Tolerance: 300s, matching Stripe's own libraries. Stripe explicitly warns
 * that a tolerance of 0 disables the recency check, which is why the env knob
 * cannot express 0 (a zero/negative value falls through to the configured
 * window instead of turning the check off).
 */
@Injectable()
export class StripeSignatureStrategy extends TsV1HmacStrategy {
  readonly id = SignatureStrategyENUM.STRIPE_V1;
  protected readonly defaultToleranceSeconds = 300;
  protected readonly toleranceEnvVar = 'KF_STRIPE_WEBHOOK_TOLERANCE_SECONDS';
}
