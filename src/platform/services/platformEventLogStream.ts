import { Injectable } from '@nestjs/common';
import { PlatformEventLogDTO } from '@kineticflux/shared-dto';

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

const MAX_PER_USER = Number(process.env['PLATFORM_EVENT_LOG_SSE_MAX_PER_USER'] ?? 3);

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

@Injectable()
export class PlatformEventLogStream {
  private readonly connections = new Map<string, ConnectionState>();

  subscribe(connectionId: string, predicate: Predicate, capacity = Number(process.env['PLATFORM_EVENT_LOG_SSE_BUFFER_SIZE'] ?? 200), userId: string | null = null) {
    if (userId) {
      const userConns = [...this.connections.values()].filter((c) => c.userId === userId);
      if (userConns.length >= MAX_PER_USER) {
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
      },
    };
  }

  push(row: PlatformEventLogDTO): void {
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
