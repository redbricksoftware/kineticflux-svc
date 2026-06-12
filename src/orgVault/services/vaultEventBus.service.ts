import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

export interface VaultEvent {
  id: string; // monotonic per-org counter ("org-vault-42")
  type: string; // e.g., "rotation.progress"
  orgId: string;
  operationId?: string; // present for rotation/migration events
  timestamp: string; // ISO 8601
  data: Record<string, unknown>; // type-specific payload
}

const CIRCULAR_BUFFER_CAPACITY = 200;
const HEARTBEAT_INTERVAL_MS = 30_000;

class CircularBuffer<T> {
  private readonly items: (T | undefined)[];
  private head = 0; // index of next write
  private size = 0;

  constructor(private readonly capacity: number) {
    this.items = new Array<T | undefined>(capacity).fill(undefined);
  }

  push(item: T): void {
    this.items[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) {
      this.size++;
    }
  }

  toArray(): T[] {
    if (this.size === 0) return [];
    const result: T[] = [];
    // Oldest item starts at (head - size + capacity) % capacity
    const start = (this.head - this.size + this.capacity) % this.capacity;
    for (let i = 0; i < this.size; i++) {
      const idx = (start + i) % this.capacity;
      result.push(this.items[idx] as T);
    }
    return result;
  }

  /**
   * Returns all items that appear AFTER the first item for which predicate
   * returns true. If predicate never matches, returns an empty array.
   */
  since(predicate: (item: T) => boolean): T[] {
    const all = this.toArray();
    const matchIdx = all.findIndex(predicate);
    if (matchIdx === -1) return [];
    return all.slice(matchIdx + 1);
  }
}

interface OrgBusSlot {
  buffer: CircularBuffer<VaultEvent>;
  subscribers: Set<Response>;
  counter: number;
  heartbeats: Map<Response, NodeJS.Timeout>;
}

@Injectable()
export class VaultEventBusService {
  private readonly slots = new Map<string, OrgBusSlot>();

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Publish an event for the given org.
   *
   * Assigns the next monotonic ID (`org-vault-N`), writes it to all live
   * subscribers, then appends a copy to the buffer.
   *
   * SECURITY (V1): the SSE stream is METADATA-ONLY — recovery SHARE material
   * MUST NEVER traverse it, on EITHER the live write OR the buffered replay.
   * Previously only the buffer stripped `shares` while live subscribers received
   * the full payload; that live path leaked share material to any client holding
   * the SSE connection. Recovery shares are returned exclusively in the HTTP
   * response body of the rotate-preview / recovery-shares / recover endpoints
   * (delivered once, saved by the user). Here we strip `shares` from the SINGLE
   * event object BEFORE it is either written live or buffered, so neither channel
   * can carry it. Metadata (operationId, threshold, totalShares, counts) still
   * flows so the wizard can track progress.
   */
  publish(orgId: string, type: string, data: Record<string, unknown>): VaultEvent {
    const slot = this.getOrCreate(orgId);
    slot.counter++;

    const event: VaultEvent = {
      id: `org-vault-${slot.counter}`,
      type,
      orgId,
      operationId: typeof data['operationId'] === 'string' ? data['operationId'] : undefined,
      timestamp: new Date().toISOString(),
      // Strip share material up front — it must never reach SSE (live or replay).
      data: this.stripShareData(data),
    };

    const wire = this.toWireFormat(event);

    // Live delivery — metadata only (shares already stripped above).
    for (const res of slot.subscribers) {
      if (!res.writableEnded) {
        res.write(wire);
      }
    }

    // Buffer storage — same metadata-only event used for replay.
    slot.buffer.push(event);

    return event;
  }

  /**
   * Register `res` as a subscriber for the given org.
   *
   * If `lastEventId` is provided, replays all buffered events that occurred
   * after the event with that ID. Starts a 30-second heartbeat to keep the
   * connection alive through proxies.
   */
  subscribe(orgId: string, res: Response, lastEventId?: string): void {
    const slot = this.getOrCreate(orgId);
    slot.subscribers.add(res);

    // Replay missed events
    if (lastEventId !== undefined) {
      const missed = slot.buffer.since((e) => e.id === lastEventId);
      for (const event of missed) {
        if (!res.writableEnded) {
          res.write(this.toWireFormat(event));
        }
      }
    }

    // Start heartbeat
    const timer = setInterval(() => {
      if (res.writableEnded) {
        this.unsubscribe(orgId, res);
        return;
      }
      res.write(':heartbeat\n\n');
    }, HEARTBEAT_INTERVAL_MS);

    slot.heartbeats.set(res, timer);
  }

  /**
   * Remove `res` from the subscriber set and clear its heartbeat timer.
   *
   * svc-22-F3: once a slot's subscriber set is empty and its buffer holds no
   * recent events (counter > 0 means the org has been active but the buffer is
   * a fixed-capacity ring, so residual memory is bounded), reap the slot entry
   * to prevent monotonic Map growth across the service lifetime.  The reap is
   * intentionally deferred one tick via setImmediate to avoid deleting the slot
   * mid-publish if the caller's SSE 'close' fires while publish() is iterating
   * subscribers.
   */
  unsubscribe(orgId: string, res: Response): void {
    const slot = this.slots.get(orgId);
    if (!slot) return;

    slot.subscribers.delete(res);

    const timer = slot.heartbeats.get(res);
    if (timer !== undefined) {
      clearInterval(timer);
      slot.heartbeats.delete(res);
    }

    // Reap empty slot — deferred to avoid iterator invalidation in publish().
    if (slot.subscribers.size === 0) {
      setImmediate(() => {
        const current = this.slots.get(orgId);
        // Re-check: a subscribe() could have raced in between.
        if (current && current.subscribers.size === 0) {
          this.slots.delete(orgId);
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private getOrCreate(orgId: string): OrgBusSlot {
    let slot = this.slots.get(orgId);
    if (!slot) {
      slot = {
        buffer: new CircularBuffer<VaultEvent>(CIRCULAR_BUFFER_CAPACITY),
        subscribers: new Set(),
        counter: 0,
        heartbeats: new Map(),
      };
      this.slots.set(orgId, slot);
    }
    return slot;
  }

  private toWireFormat(event: VaultEvent): string {
    return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...event.data, timestamp: event.timestamp })}\n\n`;
  }

  /**
   * Return a copy of the event data with the `shares` field removed. Share
   * material is delivered ONLY in HTTP response bodies, never over SSE, so it is
   * stripped before an event is either written live or buffered for replay.
   */
  private stripShareData(data: Record<string, unknown>): Record<string, unknown> {
    if (!('shares' in data)) return data;
    const { shares: _shares, ...rest } = data;
    void _shares; // intentionally discarded — never goes on the wire
    return rest;
  }
}
