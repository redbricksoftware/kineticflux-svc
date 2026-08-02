import { Injectable } from '@nestjs/common';
import { PlatformEventLogDTO } from '@kineticflux/shared-dto';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { RedisFanoutBus, type FanoutSubscription } from '../../shared/eventing/redisFanoutBus.service.js';
import { PLATFORM_EVENT_LOG_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { platformEventLogSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';

type Predicate = (row: PlatformEventLogDTO) => boolean;

interface ConnectionState {
  id: string;
  userId: string | null;
  predicate: Predicate;
  /** Maximum rows delivered synchronously per event-loop tick before drops begin. */
  capacity: number;
  /**
   * Count of rows delivered synchronously during the current tick.
   * Resets at the start of each setImmediate boundary.
   */
  tickDeliveryCount: number;
  /** Accumulated drops since the last gap event was emitted. */
  pendingGap: number;
  /** True once setImmediate has been scheduled to emit the pending gap. */
  gapScheduled: boolean;
  onLogCb: (row: PlatformEventLogDTO) => void;
  onGapCb: (gap: { droppedCount: number; since: string }) => void;
  /** True once onLog has been registered. */
  ready: boolean;
}

// Number(env)-fail-open sweep: a malformed value used to silently resolve to
// NaN, and `userConns.length >= NaN` is always false — this per-user
// concurrent-SSE cap (a DoS-adjacent resource bound) would be silently
// DISABLED rather than surfacing the misconfig.
//
// ADR 2026-08-02 B3: enforced cluster-wide via SseSlotAccountingService. Before
// that the effective cap was N × this value, so an ops user could hold 3 tails
// per pod — and unlike the org caps, 3 is small enough that the inflation
// factor dominates the number.
const MAX_PER_USER = requirePosIntEnv('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER', process.env['PLATFORM_EVENT_LOG_SSE_MAX_PER_USER'], 3);

/**
 * Thrown by subscribe() when a single user exceeds their concurrent-SSE cap.
 * Carries a fixed HTTP 429 status so the controller can map it via an
 * instanceof narrow instead of probing an untyped `err.status`/`err.message`.
 */
export class PlatformEventLogSseLimitError extends Error {
  readonly status = 429 as const;

  constructor() {
    super('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER');
    this.name = 'PlatformEventLogSseLimitError';
  }
}

/**
 * Local tail fan-out for the platform event-log SSE surface (ADR 2026-08-02, P5).
 *
 * Each pod holds its own connection `Map` and applies each connection's
 * predicate locally; the rows it applies them to arrive on
 * `kf:platform-event-log` via `RedisFanoutBus` rather than from a direct
 * in-process call by whichever pod happened to handle the mutation. Before
 * that, an ops user tailing the log saw only the ~1/N of events processed by
 * their own pod — silently, because the `gap` signal counts only LOCAL
 * backpressure drops, so a partial view was indistinguishable from a quiet
 * system. That is the worst version of this bug: a forensics surface that
 * under-reports during exactly the incident someone would trust it in.
 *
 * One shared channel rather than per-filter channels, because the filters are
 * arbitrary client-supplied predicates; keeping the predicate evaluation local
 * is what leaves `buildPredicate`, the `gap` semantics and the SSE wire format
 * untouched.
 *
 * The Redis subscription is refcounted on connection count: opened when the
 * first tail connects to this pod, closed when the last leaves. Nothing
 * subscribes on an idle pod, so a pod with no ops user attached does not parse
 * the (relatively chatty) mutation feed at all.
 */
@Injectable()
export class PlatformEventLogStream {
  private readonly connections = new Map<string, ConnectionState>();
  private busSub: FanoutSubscription | null = null;

  constructor(
    private readonly bus: RedisFanoutBus,
    private readonly slots: SseSlotAccountingService,
  ) {}

  /**
   * Async since B3: the per-user cap check now includes a Redis round trip. The
   * controller already awaits it before flushing headers, which is what keeps
   * the 429 a real HTTP response rather than a mid-stream error.
   *
   * Anonymous connections (`userId === null`) are uncapped exactly as before —
   * the cap is per-identity, and there is no scope key to account against.
   */
  async subscribe(connectionId: string, predicate: Predicate, capacity = requirePosIntEnv('PLATFORM_EVENT_LOG_SSE_BUFFER_SIZE', process.env['PLATFORM_EVENT_LOG_SSE_BUFFER_SIZE'], 200), userId: string | null = null) {
    if (userId) {
      // Local bound first (free, no round trip), then the cluster-wide one. The
      // local map is retained as the fail-open floor: on a Redis outage
      // `admit()` returns admitted with count -1 and this check is the only
      // bound left, i.e. exactly the pre-B3 per-pod behaviour.
      const userConns = [...this.connections.values()].filter((c) => c.userId === userId);
      if (userConns.length >= MAX_PER_USER) {
        throw new PlatformEventLogSseLimitError();
      }
      const admission = await this.slots.admit(platformEventLogSseSlotsKey(userId), connectionId, MAX_PER_USER);
      if (!admission.admitted) {
        throw new PlatformEventLogSseLimitError();
      }
    }

    const state: ConnectionState = {
      id: connectionId,
      userId,
      predicate,
      capacity,
      tickDeliveryCount: 0,
      pendingGap: 0,
      gapScheduled: false,
      onLogCb: () => {},
      onGapCb: () => {},
      ready: false,
    };
    this.connections.set(connectionId, state);
    this.ensureBusSubscription();

    return {
      onLog: (cb: (row: PlatformEventLogDTO) => void) => {
        state.onLogCb = cb;
        state.ready = true;
      },
      onGap: (cb: (gap: { droppedCount: number; since: string }) => void) => {
        state.onGapCb = cb;
      },
      unsubscribe: () => {
        this.connections.delete(connectionId);
        // ADR B3: drop the cluster-wide slot. Fire-and-forget so `unsubscribe`
        // stays synchronous for the controller's express `close` handler;
        // `release()` swallows its own errors, and one that fails ages out via
        // the staleness prune rather than leaking the slot.
        if (userId) void this.slots.release(platformEventLogSseSlotsKey(userId), connectionId);
        this.releaseBusSubscriptionIfIdle();
      },
    };
  }

  /**
   * ADR B3: refresh a connection's cluster-wide slot. Called from the
   * controller's existing 25 s SSE keepalive tick — no timer of its own — so a
   * live tail never ages out of the ZSET while a crashed pod's entries do.
   * No-ops for an unknown or anonymous connection.
   */
  touch(connectionId: string): void {
    const state = this.connections.get(connectionId);
    if (!state?.userId) return;
    void this.slots.touch(platformEventLogSseSlotsKey(state.userId), connectionId);
  }

  private ensureBusSubscription(): void {
    if (this.busSub) return;
    this.busSub = this.bus.subscribe<PlatformEventLogDTO>(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, (row) => {
      this.deliverLocal(row);
    });
  }

  private releaseBusSubscriptionIfIdle(): void {
    if (this.connections.size > 0 || !this.busSub) return;
    this.busSub.unsubscribe();
    this.busSub = null;
  }

  /**
   * Apply every local connection's predicate and backpressure accounting to one
   * row. Fed by the bus subscription in {@link ensureBusSubscription} — NOT by
   * producers, which publish on `PLATFORM_EVENT_LOG_FANOUT_CHANNEL` so that
   * every pod's tails see the row, not just the pod that handled the mutation.
   */
  deliverLocal(row: PlatformEventLogDTO): void {
    for (const state of this.connections.values()) {
      if (!state.predicate(row)) continue;
      if (!state.ready) continue;

      if (state.tickDeliveryCount < state.capacity) {
        // Deliver directly and synchronously to the consumer.
        state.tickDeliveryCount += 1;
        state.onLogCb(row);

        // Schedule tick reset so the delivery window reopens next tick.
        if (!state.gapScheduled) {
          state.gapScheduled = true;
          setImmediate(() => {
            const dropped = state.pendingGap;
            state.pendingGap = 0;
            state.tickDeliveryCount = 0;
            state.gapScheduled = false;
            if (dropped > 0) {
              state.onGapCb({ droppedCount: dropped, since: new Date().toISOString() });
            }
          });
        }
      } else {
        // Consumer is at its per-tick capacity — drop this row.
        state.pendingGap += 1;
        if (!state.gapScheduled) {
          state.gapScheduled = true;
          setImmediate(() => {
            const dropped = state.pendingGap;
            state.pendingGap = 0;
            state.tickDeliveryCount = 0;
            state.gapScheduled = false;
            if (dropped > 0) {
              state.onGapCb({ droppedCount: dropped, since: new Date().toISOString() });
            }
          });
        }
      }
    }
  }

  activeConnectionCount(): number {
    return this.connections.size;
  }
}
