import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { FANOUT_MAX_PAYLOAD_BYTES, FANOUT_PUBLISH_REDIS_CLIENT, FANOUT_SUBSCRIBE_REDIS_CLIENT } from './fanout.constants.js';
import { boundedQuit } from '../redisShutdownGuard.js';

/** Wire envelope. `v` lets a future shape change be dropped rather than mis-parsed by a pod running older code mid-rolling-deploy. */
const ENVELOPE_VERSION = 1;

export type FanoutHandler<T> = (payload: T) => void;

export interface FanoutSubscription {
  /**
   * Resolves once Redis has ACKed the `SUBSCRIBE` for this channel (or
   * immediately, if the pod was already subscribed on behalf of another
   * handler). Messages published before this settles are NOT delivered — pub/sub
   * has no backlog. Callers that need correctness across that window get it from
   * their REST/poll fallback, not from here; tests await it to remove the race.
   */
  readonly ready: Promise<void>;
  /** Idempotent. Drops the handler and, when it was the last one on the channel, `UNSUBSCRIBE`s. */
  unsubscribe(): void;
}

/**
 * Cross-replica fan-out for svc's process-local live-push surfaces.
 *
 * The problem it solves: several SSE surfaces hold their subscriber set in a
 * process-local `Map`/rxjs `Subject`, so an event produced on pod A never
 * reaches an `EventSource` parked on pod B — at N replicas roughly (N−1)/N of
 * frames are lost. The fix is to stop calling the local sink directly:
 * producers `publish()`, every pod `subscribe()`s, and each pod feeds its OWN
 * local `Subject`/`Map` from the subscription. Controllers, guards, permissions
 * and the SSE wire format are untouched — only what feeds the sink changes.
 *
 * Deliberately NOT routed through `../sse-gateway`: that service does exactly
 * one authz shape (token signature + run↔org ownership), these surfaces need
 * per-user identity binding and platform-admin gating, and extending it would
 * widen its documented `tokenVersion`/deactivation divergence into privileged
 * surfaces. Its O(1)-fan-out advantage is also irrelevant at this volume.
 * (ADR 2026-08-02 §3.)
 *
 * **Delivery is best-effort and MUST stay paired with a REST/poll fallback.**
 * Redis pub/sub is fire-and-forget: a message published while a pod is
 * disconnected is gone, and `publish()` never throws so a Redis blip cannot
 * fail the mutation that produced the event (the notification row and the
 * event-log row are both already committed by then). A Redis outage must
 * degrade these surfaces to "slow", never to "wrong".
 *
 * Producers do NOT short-circuit to their local sink before publishing. Every
 * pod — including the publisher — receives its own message back through the
 * subscription, so there is exactly one delivery path, and a bug in it fails
 * uniformly in dev instead of only under N≥2 in production.
 *
 * Reconnect: ioredis restores channel subscriptions itself on reconnect
 * (`autoResubscribe`, default on — `event_handler.js` replays
 * `condition.subscriber.channels('subscribe')`), so this class does not
 * re-issue them. Messages published during the disconnect are still lost, per
 * the fire-and-forget contract above.
 */
@Injectable()
export class RedisFanoutBus implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisFanoutBus.name);

  /** Channel → its handlers plus the in-flight/settled SUBSCRIBE ack. */
  private readonly channels = new Map<string, { handlers: Set<FanoutHandler<never>>; ready: Promise<void> }>();

  constructor(
    @Inject(FANOUT_PUBLISH_REDIS_CLIENT) private readonly publisher: Redis,
    @Inject(FANOUT_SUBSCRIBE_REDIS_CLIENT) private readonly subscriber: Redis,
  ) {
    // ONE listener for the whole pod, attached once. Registering per
    // subscription would trip Node's max-listeners warning as soon as a few
    // dozen users opened a bell stream.
    this.subscriber.on('message', (channel: string, raw: string) => {
      this.dispatch(channel, raw);
    });
  }

  /**
   * Fan a payload out to every pod subscribed to `channel`. Never throws and
   * never rejects — see the class doc. `payload` must be JSON round-trippable;
   * both current producers pass an already-serialised DTO (ISO date strings,
   * plain jsonb objects), so the round trip is an identity.
   */
  async publish(channel: string, payload: unknown): Promise<void> {
    let body: string;
    try {
      body = JSON.stringify({ v: ENVELOPE_VERSION, d: payload });
    } catch (err) {
      // Circular reference or a BigInt — a producer bug, not an infra fault.
      this.logger.warn(`fanout publish skipped: payload not serializable (channel=${channel})`, err);
      return;
    }

    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > FANOUT_MAX_PAYLOAD_BYTES) {
      this.logger.warn(`fanout publish skipped: payload ${bytes}B exceeds KF_FANOUT_MAX_PAYLOAD_BYTES=${FANOUT_MAX_PAYLOAD_BYTES} (channel=${channel})`);
      return;
    }

    try {
      await this.publisher.publish(channel, body);
    } catch (err) {
      this.logger.warn(`fanout publish failed (channel=${channel})`, err);
    }
  }

  /**
   * Register a handler for `channel` on this pod. Synchronous by design — the
   * two call sites run inside an rxjs Observable factory and a connection-open
   * path, neither of which can await — with the SUBSCRIBE ack exposed on the
   * returned handle for callers that care.
   */
  subscribe<T>(channel: string, handler: FanoutHandler<T>): FanoutSubscription {
    const existing = this.channels.get(channel);
    let entry: { handlers: Set<FanoutHandler<never>>; ready: Promise<void> };

    if (existing) {
      existing.handlers.add(handler);
      entry = existing;
    } else {
      entry = {
        handlers: new Set<FanoutHandler<never>>([handler]),
        // Swallowed: a failed SUBSCRIBE leaves the pod with a live local sink
        // and no feed, which is exactly the pre-bus behaviour — degraded, not
        // broken, and the surface's poll fallback covers it.
        ready: this.subscriber
          .subscribe(channel)
          .then(() => undefined)
          .catch((err: unknown) => {
            this.logger.error(`fanout SUBSCRIBE failed (channel=${channel}) — this pod will not receive live frames for it`, err);
          }),
      };
      this.channels.set(channel, entry);
    }

    let live = true;
    return {
      ready: entry.ready,
      unsubscribe: () => {
        if (!live) return;
        live = false;
        const current = this.channels.get(channel);
        if (!current) return;
        current.handlers.delete(handler);
        if (current.handlers.size > 0) return;

        // Last handler for this channel — release it. Commands are ordered on
        // the connection, so a re-`subscribe()` issued immediately after still
        // lands after this UNSUBSCRIBE and the final state matches the map.
        this.channels.delete(channel);
        this.subscriber.unsubscribe(channel).catch((err: unknown) => {
          this.logger.warn(`fanout UNSUBSCRIBE failed (channel=${channel})`, err);
        });
      },
    };
  }

  /** Channels this pod currently holds a subscription for — for tests and diagnostics. */
  subscribedChannels(): string[] {
    return [...this.channels.keys()];
  }

  private dispatch(channel: string, raw: string): void {
    const entry = this.channels.get(channel);
    if (!entry || entry.handlers.size === 0) return;

    let payload: unknown;
    try {
      const envelope = JSON.parse(raw) as { v?: unknown; d?: unknown };
      if (envelope?.v !== ENVELOPE_VERSION) {
        this.logger.warn(`fanout message dropped: unknown envelope version ${String(envelope?.v)} (channel=${channel})`);
        return;
      }
      payload = envelope.d;
    } catch (err) {
      this.logger.warn(`fanout message dropped: malformed JSON (channel=${channel})`, err);
      return;
    }

    // Snapshot: a handler is allowed to unsubscribe itself from inside delivery.
    for (const handler of [...entry.handlers]) {
      try {
        (handler as FanoutHandler<unknown>)(payload);
      } catch (err) {
        // One bad consumer must not starve the others on this channel.
        this.logger.warn(`fanout handler threw (channel=${channel})`, err);
      }
    }
  }

  // SHUTDOWN-DRAIN-HANG: bounded — neither fanout client carries a
  // commandTimeout (the subscriber can't, by design; the publisher shares the
  // same factory), so an unbounded quit() here never settles if this pod
  // published or subscribed while Redis was already down. See
  // redisShutdownGuard.ts.
  async onApplicationShutdown(): Promise<void> {
    this.channels.clear();
    await Promise.all([boundedQuit(this.publisher, 'FANOUT_PUBLISH_REDIS_CLIENT'), boundedQuit(this.subscriber, 'FANOUT_SUBSCRIBE_REDIS_CLIENT')]);
  }
}
