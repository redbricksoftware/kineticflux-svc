import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PlatformEventLogService } from './platformEventLog.service';
import { extractActorUserId, extractOrgId } from './platformEventLogExtract';

@Injectable()
export class PlatformEventLogListener {
  private readonly logger = new Logger(PlatformEventLogListener.name);

  constructor(private readonly svc: PlatformEventLogService) {}

  @OnEvent('**', { async: true })
  async onAnyEvent(payload: unknown, event?: string | string[]): Promise<void> {
    const eventName = Array.isArray(event) ? event.join('.') : event ?? 'unknown';

    // Recursion guard — never persist our own internal events.
    if (eventName.startsWith('platform.eventLog.')) return;

    try {
      await this.svc.record({
        eventName,
        organizationId: extractOrgId(payload),
        actorUserId: extractActorUserId(payload),
        payload: (typeof payload === 'object' && payload !== null) ? (payload as Record<string, unknown>) : { _wrapped: payload },
        occurredAt: new Date(),
      });
    } catch (err) {
      // Defense-in-depth: PlatformEventLogService.record already swallows; this is the outer net.
      this.logger.error('platform_event_log listener threw unexpectedly', err);
    }
  }
}
