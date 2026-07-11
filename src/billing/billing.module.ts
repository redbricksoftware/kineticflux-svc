import { Module } from '@nestjs/common';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';

/**
 * Public Stripe webhook ingress. Kept as its own module (rather than folded
 * into TokenSvcModule) because it is unauthenticated, org-unscoped, and
 * conceptually separate from the admin/org-authenticated token-svc proxy
 * routes — it only needs `TokenSvcClientService` (exported by TokenSvcModule)
 * to forward the raw bytes downstream.
 */
@Module({
  imports: [TokenSvcModule],
  controllers: [StripeWebhookController],
})
export class BillingModule {}
