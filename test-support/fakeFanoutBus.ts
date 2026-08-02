import type { FanoutHandler, FanoutSubscription, RedisFanoutBus } from '../src/shared/eventing/redisFanoutBus.service.js';

/**
 * In-memory stand-in for Redis pub/sub, shared by every `RedisFanoutBus` handed
 * out from one hub.
 *
 * The point is that ONE hub can back SEVERAL bus instances, so a spec can wire
 * "pod A's producer" and "pod B's SSE service" over separate buses and assert
 * the frame actually crosses — the property the whole ADR is about, provable at
 * the service level without Redis. (The wire itself is covered against a real
 * Redis in `redisFanoutBus.int-spec.ts`; this fake proves the CALL SITES are
 * wired to the bus at all, which is what a per-service spec can meaningfully
 * pin.)
 *
 * Payloads are JSON round-tripped exactly as the real bus does, so a producer
 * that publishes a `Date`, `undefined`, or a class instance fails here too
 * instead of passing on an object identity the wire would never preserve.
 */
export class FakeFanoutHub {
  private readonly channels = new Map<string, Set<FanoutHandler<never>>>();

  /** Every publish seen, in order — for asserting channel + payload. */
  readonly published: Array<{ channel: string; payload: unknown }> = [];

  /** Channels with at least one live handler across all buses on this hub. */
  activeChannels(): string[] {
    return [...this.channels.entries()].filter(([, hs]) => hs.size > 0).map(([c]) => c);
  }

  /** A bus instance backed by this hub — pass one per simulated pod. */
  bus(): RedisFanoutBus {
    const { channels, published } = this;
    const fake = {
      publish: (channel: string, payload: unknown): Promise<void> => {
        // Wrapped in an object so an `undefined` payload survives the round
        // trip the same way the real envelope's `d` field does.
        const { d: delivered } = JSON.parse(JSON.stringify({ d: payload })) as { d: unknown };
        published.push({ channel, payload: delivered });
        for (const handler of [...(channels.get(channel) ?? [])]) {
          (handler as FanoutHandler<unknown>)(delivered);
        }
        return Promise.resolve();
      },
      subscribe: <T>(channel: string, handler: FanoutHandler<T>): FanoutSubscription => {
        let set = channels.get(channel);
        if (!set) {
          set = new Set();
          channels.set(channel, set);
        }
        set.add(handler);
        let live = true;
        return {
          ready: Promise.resolve(),
          unsubscribe: () => {
            if (!live) return;
            live = false;
            const current = channels.get(channel);
            current?.delete(handler);
            if (current && current.size === 0) channels.delete(channel);
          },
        };
      },
      subscribedChannels: () => this.activeChannels(),
    };
    return fake as unknown as RedisFanoutBus;
  }
}

/** Convenience for specs that need a bus but never assert on fan-out. */
export function fakeBus(): RedisFanoutBus {
  return new FakeFanoutHub().bus();
}
