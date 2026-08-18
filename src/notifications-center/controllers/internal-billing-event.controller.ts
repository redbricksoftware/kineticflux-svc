import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import { NotifyInternalGuard } from '../guards/notify-internal.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { NotificationService, type EmitBillingEventResult } from '../services/notification.service.js';

/**
 * token-svc → svc billing-event notification bridge (Flux D Task 20).
 * `/internal/*` — no user JWT, no `@RequirePermissions`; `NotifyInternalGuard`
 * IS the auth (Bearer `NOTIFY_INTERNAL_TOKEN` + v2 HMAC + nonce replay).
 * Fans out to in-app notification rows (always) and SES email
 * (prefs-gated) — see `NotificationService.emitBillingEvent`.
 */
@ApiTags('notifications-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing NOTIFY_INTERNAL_TOKEN bearer / HMAC.' })
@UseGuards(NotifyInternalGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/notifications')
@Public()
export class InternalBillingEventController {
  constructor(private readonly notifications: NotificationService) {}

  @Post('billing-event')
  @ApiOperation({ summary: 'Fan out a billing event to in-app + email notifications (token-svc bridge only)' })
  async billingEvent(@Body() dto: BillingEventDTO): Promise<EmitBillingEventResult> {
    return this.notifications.emitBillingEvent(dto);
  }
}
