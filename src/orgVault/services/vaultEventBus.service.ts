import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

export interface VaultEvent {
  id: string;           // monotonic per-org counter ("org-vault-42")
  type: string;         // e.g., "rotation.progress"
  orgId: string;
  operationId?: string; // present for rotation/migration events
  timestamp: string;    // ISO 8601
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
   * subscribers, then appends a safe copy to the buffer.
   *
   * SECURITY: `rotation.completed` events are stored in the buffer with the
   * `shares` field stripped so that replays do not expose key-shares to
   * late-joining clients. The live write includes shares.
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
      data,
    };

    const wire = this.toWireFormat(event);

    // Live delivery — full payload including shares
    for (const res of slot.subscribers) {
      if (!res.writableEnded) {
        res.write(wire);
      }
    }

    // Buffer storage — strip shares from rotation.completed for safety
    const buffered = type === 'rotation.completed' ? this.stripShares(event) : event;
    slot.buffer.push(buffered);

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

  private stripShares(event: VaultEvent): VaultEvent {
    const { shares: _shares, ...rest } = event.data as Record<string, unknown>;
    void _shares; // intentionally discarded
    return {
      ...event,
      data: rest,
    };
  }
}
