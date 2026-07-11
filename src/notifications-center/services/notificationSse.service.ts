import { Injectable, Logger } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map, takeUntil } from 'rxjs/operators';

/**
 * Local shape mirroring `@nestjs/common`'s `MessageEvent` — same
 * local-interface convention used by the sibling `@Sse` surfaces
 * (`platform/health`, `platform/queue-health`) rather than importing the
 * DOM-shadowing type.
 */
export interface MessageEvent {
  data: string;
  type?: string;
  id?: string;
  retry?: number;
}

/**
 * Discriminated payload a producer pushes onto a user's notification stream.
 * `type` MUST also be embedded inside the serialized `data`, not only on the
 * SSE `event:` line — some clients (and intermediate proxies) never inspect
 * the envelope's `type` and only see the JSON body (workspace convention:
 * `feedback_sse-wire-format-type-in-data`).
 */
export interface NotificationSseEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * Per-user SSE fan-out for the in-app notification bell. Ported from
 * projulous's `notification/services/notificationSse.service.ts`
 * (subscribe/unsubscribe) — one `Subject` per connected recipient, with a
 * 30s heartbeat comment to keep the connection alive through proxies/ALBs.
 *
 * `unsubscribe(userId)` is a deliberate cleanup call (not tied to the HTTP
 * connection lifecycle) — an SSE client disconnecting only tears down its
 * own subscription to the shared per-user Subject, so a page reload doesn't
 * churn the `clients` map.
 */
@Injectable()
export class NotificationSseService {
  private readonly logger = new Logger(NotificationSseService.name);
  private readonly clients = new Map<string, Subject<NotificationSseEvent>>();

  subscribe(userId: string): Observable<MessageEvent> {
    if (!this.clients.has(userId)) {
      this.clients.set(userId, new Subject<NotificationSseEvent>());
    }
    const subject = this.clients.get(userId)!;

    const heartbeat$: Observable<MessageEvent> = interval(30000).pipe(
      takeUntil(subject),
      map(() => ({ data: '' })),
    );
    const events$: Observable<MessageEvent> = subject.pipe(map((e) => ({ type: e.type, data: JSON.stringify(e) })));

    return new Observable<MessageEvent>((subscriber) => {
      const heartbeatSub = heartbeat$.subscribe((event) => subscriber.next(event));
      const eventsSub = events$.subscribe({
        next: (event) => subscriber.next(event),
        complete: () => {
          heartbeatSub.unsubscribe();
          subscriber.complete();
        },
        error: (err: unknown) => {
          heartbeatSub.unsubscribe();
          subscriber.error(err);
        },
      });

      return () => {
        heartbeatSub.unsubscribe();
        eventsSub.unsubscribe();
      };
    });
  }

  emit(userId: string, event: NotificationSseEvent): void {
    const subject = this.clients.get(userId);
    if (subject) {
      subject.next(event);
    }
  }

  unsubscribe(userId: string): void {
    const subject = this.clients.get(userId);
    if (subject) {
      subject.complete();
      this.clients.delete(userId);
      this.logger.debug(`SSE client disconnected: ${userId}`);
    }
  }
}
