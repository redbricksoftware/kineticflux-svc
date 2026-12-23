import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PlatformEventLogService } from './platformEventLog.service.js';
import { extractActorUserId, extractOrgId } from './platformEventLogExtract.js';

// Extends the EventEmitter2 listener `this` context type.
// EventEmitter2 sets `this.event` on the raw listener function to expose the
// matched event name for wildcard patterns. This interface types that shape.
interface Ee2ListenerThis {
  event: string | string[];
}

@Injectable()
export class PlatformEventLogListener implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PlatformEventLogListener.name);

  // Stored as instance property so onApplicationShutdown can remove by reference.
  private readonly _rawListener: (this: Ee2ListenerThis, payload: unknown) => void;

  constructor(
    private readonly svc: PlatformEventLogService,
    private readonly eventEmitter: EventEmitter2,
  ) {
    // Must be a regular function expression (not arrow) so that EventEmitter2
    // can set `this.event` on it via its internal listener context mechanism.
    // Arrow functions ignore the `this` EventEmitter2 tries to assign; regular
    // functions receive it correctly.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const listener_self = this;
    this._rawListener = function (this: Ee2ListenerThis, payload: unknown) {
      const raw = this.event;
      const eventName = Array.isArray(raw) ? raw.join('.') : (raw ?? 'unknown');
      listener_self.handlePayload(payload, eventName).catch((err) => {
        listener_self.logger.error('platform_event_log listener threw unexpectedly', err);
      });
    };
  }

  // We register directly on EventEmitter2 (not via @OnEvent decorator) because
  // @nestjs/event-emitter's decorator wrapper calls the handler via
  // Function.prototype.call(instance, ...args), which assigns the NestJS
  // provider instance as `this` — NOT the EventEmitter2 listener context.
  // That means `this.event` (the only reliable way to read the wildcard event
  // name) is inaccessible via the decorator path, and every record would store
  // eventName='unknown'. Direct registration preserves the EE2 listener context.
  onApplicationBootstrap(): void {
    this.eventEmitter.on('**', this._rawListener);
  }

  onApplicationShutdown(): void {
    this.eventEmitter.off('**', this._rawListener);
  }

  async handlePayload(payload: unknown, eventName: string): Promise<void> {
    // Recursion guard — never persist our own internal events.
    if (eventName.startsWith('platform.eventLog.')) return;

    try {
      await this.svc.record({
        eventName,
        organizationId: extractOrgId(payload),
        actorUserId: extractActorUserId(payload, eventName),
        payload: typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : { _wrapped: payload },
        occurredAt: new Date(),
      });
    } catch (err) {
      // Defense-in-depth: PlatformEventLogService.record already swallows; this is the outer net.
      this.logger.error('platform_event_log listener threw unexpectedly', err);
    }
  }
}
