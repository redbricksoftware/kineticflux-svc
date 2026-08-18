import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InternalPlatformEventPostBodyDTO } from '@kineticflux/shared-dto/platform/internalPlatformEvent.dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { PlatformEventLogService } from '../services/platformEventLog.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

const FIVE_MIN_MS = 5 * 60_000;

@ApiTags('platform-internal')
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/platform-event')
@UseGuards(InternalRunnerGuard)
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalPlatformEventController {
  constructor(private readonly svc: PlatformEventLogService) {}

  @Post()
  @HttpCode(204)
  @ApiOperation({ summary: 'Ingest a platform event from a sister service (token-svc / eval-svc).' })
  async ingest(@Body() body: InternalPlatformEventPostBodyDTO): Promise<void> {
    // Recursion guard — platform.eventLog.* events are emitted by the listener itself.
    if (body.eventName.startsWith('platform.eventLog.')) {
      throw new BadRequestException({ code: 'EVENT_NAME_RESERVED', message: 'platform.eventLog.* is reserved' });
    }

    // Clock-skew window: reject events timestamped more than ±5 minutes from svc clock.
    const occurredAt = new Date(body.occurredAt);
    const diffMs = Math.abs(Date.now() - occurredAt.getTime());
    if (diffMs > FIVE_MIN_MS) {
      throw new BadRequestException({ code: 'CLOCK_SKEW_EXCEEDS_WINDOW', message: 'occurredAt must be within ±5 minutes of svc clock' });
    }

    await this.svc.record({
      eventName: body.eventName,
      organizationId: body.organizationId ?? null,
      actorUserId: body.actorUserId ?? null,
      payload: body.payload,
      occurredAt,
    });
  }
}
