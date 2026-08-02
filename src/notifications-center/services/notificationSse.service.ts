import { Injectable, Logger } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map, takeUntil } from 'rxjs/operators';
import { RedisFanoutBus, type FanoutSubscription } from '../../shared/eventing/redisFanoutBus.service.js';
import { notificationFanoutChannel } from '../../shared/eventing/fanout.constants.js';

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

/** Per-recipient local sink plus the Redis subscription feeding it. */
interface ClientEntry {
  subject: Subject<NotificationSseEvent>;
  /** Open `EventSource` connections for this user ON THIS POD. */
  refCount: number;
  busSub: FanoutSubscription;
}

/**
 * Per-user SSE fan-out for the in-app notification bell (ADR 2026-08-02, P1).
 *
 * The `Subject` per recipient is still the local delivery mechanism and the SSE
 * wire format is unchanged; what feeds it is `kf:notify:<userId>` on
 * `RedisFanoutBus` rather than a direct in-process call. Before that, the
 * producer (`NotificationService.create`, reached via the token-svc billing
 * bridge) ran on an arbitrary pod while the recipient's `EventSource` sat on
 * another, so at N replicas roughly (N−1)/N of billing notifications lost both
 * the badge update and the toast — with no self-heal, since the SSE handler was
 * the only thing invalidating the unread-count query.
 *
 * A per-user channel (rather than one broadcast channel filtered locally) keeps
 * delivery O(1): a pod only ever receives frames for users connected to it.
 *
 * Refcounted per user: the Redis subscription opens with the first connection
 * for a user on this pod and closes with the last. The previous version kept
 * each `Subject` alive forever — `unsubscribe(userId)` existed but nothing ever
 * called it — which was a slow `Map` leak when the sink was purely local, but
 * would be an unbounded leak of live Redis subscriptions now. The trade is that
 * a page reload churns one SUBSCRIBE/UNSUBSCRIBE pair instead of none: two
 * Redis commands, against an unbounded leak.
 */
@Injectable()
export class NotificationSseService {
  private readonly logger = new Logger(NotificationSseService.name);
  private readonly clients = new Map<string, ClientEntry>();

  constructor(private readonly bus: RedisFanoutBus) {}

  subscribe(userId: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const entry = this.acquire(userId);

      const heartbeat$: Observable<MessageEvent> = interval(30000).pipe(
        takeUntil(entry.subject),
        map(() => ({ data: '' })),
      );
      const events$: Observable<MessageEvent> = entry.subject.pipe(map((e) => ({ type: e.type, data: JSON.stringify(e) })));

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
        this.release(userId);
      };
    });
  }

  /** Open connections for `userId` on this pod — for tests and diagnostics. */
  localConnectionCount(userId: string): number {
    return this.clients.get(userId)?.refCount ?? 0;
  }

  /**
   * Deliver to this pod's connected streams for `userId`. Fed by the bus
   * subscription in {@link acquire} — deliberately private so a producer cannot
   * reach it: calling it directly would reach only streams parked on the
   * calling pod, which is the exact defect this surface was converted to fix.
   * Producers publish on `notificationFanoutChannel(userId)` instead.
   */
  private deliverLocal(userId: string, event: NotificationSseEvent): void {
    this.clients.get(userId)?.subject.next(event);
  }

  private acquire(userId: string): ClientEntry {
    let entry = this.clients.get(userId);
    if (!entry) {
      const subject = new Subject<NotificationSseEvent>();
      entry = {
        subject,
        refCount: 0,
        busSub: this.bus.subscribe<NotificationSseEvent>(notificationFanoutChannel(userId), (event) => {
          this.deliverLocal(userId, event);
        }),
      };
      this.clients.set(userId, entry);
    }
    entry.refCount += 1;
    return entry;
  }

  private release(userId: string): void {
    const entry = this.clients.get(userId);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount > 0) return;

    this.clients.delete(userId);
    entry.busSub.unsubscribe();
    entry.subject.complete();
    this.logger.debug(`SSE client disconnected: ${userId}`);
  }
}
