import { BadRequestException, Controller, Headers, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { TokenSvcClientService } from '../token-svc/services/token-svc-client.service.js';

/**
 * Public Stripe ingress edge.
 *
 * svc holds NO Stripe secret. Auth is the `stripe-signature` header, verified
 * downstream in token-svc (`POST /v1/admin/billing/stripe/webhook`) against
 * the EXACT raw bytes Stripe signed. This controller does nothing but
 * forward `req.rawBody` (captured by httpHardening.ts's `captureRawBody` verify hook,
 * mounted for the `/webhooks` prefix — see `WEBHOOK_INGRESS_PREFIXES` in
 * httpHardening.ts) and the signature header — no parsing, no
 * re-serialization, since any re-encoding of the JSON would change the bytes
 * and break the HMAC.
 */
@ApiExcludeController()
@Public()
@Controller('webhooks/stripe')
export class StripeWebhookController {
  constructor(private readonly client: TokenSvcClientService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(@Req() req: { rawBody?: Buffer }, @Headers('stripe-signature') signature?: string): Promise<{ received: true }> {
    if (!signature) throw new BadRequestException('missing stripe-signature header');
    if (!req.rawBody) throw new BadRequestException('missing raw body');
    await this.client.forwardStripeWebhook(req.rawBody, signature);
    return { received: true };
  }
}
