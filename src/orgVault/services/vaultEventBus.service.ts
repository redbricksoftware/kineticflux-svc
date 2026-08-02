import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { Response } from 'express';
import { uuidv7 } from '@kineticflux/shared-dto';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { RedisFanoutBus, type FanoutSubscription } from '../../shared/eventing/redisFanoutBus.service.js';
import { vaultFanoutChannel } from '../../shared/eventing/fanout.constants.js';

export interface VaultEvent {
  /**
   * Opaque per-event cursor, echoed back by the browser as `Last-Event-ID`
   * (`org-vault-<uuidv7>`).
   *
   * Was a per-org counter (`org-vault-42`) held in this process. That counter is
   * unrepresentable across replicas: two pods each publishing their first event
   * for an org would BOTH mint `org-vault-1`, and replay matches by equality on
   * the FIRST buffer hit — so a colliding id resumes a reconnecting wizard from
   * the wrong point, silently skipping or repeating progress frames. uuidv7 is
   * globally unique and still time-ordered, needs no Redis round-trip (so
   * `publish` stays synchronous and its 13 call sites are untouched), and is
   * opaque to the client, which only echoes it — `web/src/api/vaultEvents.ts`
   * never parses it.
   */
  id: string;
  type: string; // e.g., "rotation.progress"
  orgId: string;
  operationId?: string; // present for rotation/migration events
  timestamp: string; // ISO 8601
  data: Record<string, unknown>; // type-specific payload
}

const CIRCULAR_BUFFER_CAPACITY = 200;
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * How long a pod keeps an org's replay buffer (and its Redis subscription) alive
 * after the last local subscriber leaves.
 *
 * The slot used to be reaped on the next `setImmediate`, which made the
 * `Last-Event-ID` buffer effectively dead code: a browser reconnect takes
 * ~1–3 s, by which point the buffer it would replay from was already gone. A
 * retention window is what makes replay actually reachable — and, because the
 * buffer is now fed from the Redis subscription, replay after a reconnect to the
 * same pod covers events published by ANY pod, which is the P4 fix. Bounded by
 * the number of orgs with vault-console activity in the last window (tiny), and
 * the buffer itself is a fixed 200-entry ring.
 */
const SLOT_RETENTION_MS = requirePosIntEnv('KF_VAULT_SSE_SLOT_RETENTION_MS', process.env['KF_VAULT_SSE_SLOT_RETENTION_MS'], 60_000, 1_000);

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
  heartbeats: Map<Response, NodeJS.Timeout>;
  /** Redis subscription feeding {@link OrgBusSlot.buffer} and the live writes. */
  busSub: FanoutSubscription;
  /** Pending retention reap, cancelled if a subscriber re-arrives. */
  reapTimer: NodeJS.Timeout | null;
}

/**
 * Per-org SSE fan-out for org-vault operations (ADR 2026-08-02, P4).
 *
 * The per-org subscriber `Set` and replay buffer are still the local delivery
 * mechanism and the SSE wire format is unchanged; what feeds them is
 * `kf:vault:<orgId>` on `RedisFanoutBus` rather than a direct in-process write.
 * Before that, a rotation/migration loop ran on whichever pod took the POST
 * while the wizard's `EventSource` sat on an arbitrary pod, so at N replicas
 * roughly (N−1)/N of rotations showed a progress bar frozen at 0 %. The
 * `useVaultOperationPoller` backstop (H50 / web-35-F1) means that was cosmetic,
 * and it remains the required fallback for the fire-and-forget bus.
 *
 * Refcounted per orgId — the Redis subscription opens with the first wizard
 * connection for an org on this pod and closes {@link SLOT_RETENTION_MS} after
 * the last one leaves. The retention window is what makes the replay buffer
 * reachable at all (see {@link SLOT_RETENTION_MS}).
 *
 * `publish()` deliberately does NOT create a slot or write to local subscribers:
 * the publishing pod receives its own frame back through the subscription like
 * every other pod, so there is exactly one delivery path and a bug in it fails
 * uniformly in dev instead of only under N≥2 in production. The consequence is
 * that a pod only buffers an org's events while it has (or recently had) a
 * subscriber for that org — a wizard that connects mid-rotation gets live frames
 * but no backfill, exactly as before, since the buffer was never a durable log.
 */
@Injectable()
export class VaultEventBusService implements OnApplicationShutdown {
  private readonly logger = new Logger(VaultEventBusService.name);
  private readonly slots = new Map<string, OrgBusSlot>();

  constructor(private readonly bus: RedisFanoutBus) {}

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Publish an event for the given org to EVERY pod.
   *
   * Assigns the event's opaque id (see {@link VaultEvent.id}) and fans it out on
   * `kf:vault:<orgId>`; local subscribers are written from the subscription, not
   * from here. Synchronous and fire-and-forget: `RedisFanoutBus.publish` never
   * throws, so a Redis blip degrades the wizard to its poll backstop rather than
   * failing the rotation that produced the event.
   *
   * SECURITY (V1): the SSE stream is METADATA-ONLY — recovery SHARE material
   * MUST NEVER traverse it, on EITHER the live write OR the buffered replay.
   * Previously only the buffer stripped `shares` while live subscribers received
   * the full payload; that live path leaked share material to any client holding
   * the SSE connection. Recovery shares are returned exclusively in the HTTP
   * response body of the rotate-preview / recovery-shares / recover endpoints
   * (delivered once, saved by the user). Here we strip `shares` from the SINGLE
   * event object BEFORE it is published, so neither the live channel nor the
   * replay buffer on any pod can carry it — the strip happens upstream of the
   * wire, not per-consumer. Metadata (operationId, threshold, totalShares,
   * counts) still flows so the wizard can track progress.
   */
  publish(orgId: string, type: string, data: Record<string, unknown>): VaultEvent {
    const event: VaultEvent = {
      id: `org-vault-${uuidv7()}`,
      type,
      orgId,
      operationId: typeof data['operationId'] === 'string' ? data['operationId'] : undefined,
      timestamp: new Date().toISOString(),
      // Strip share material up front — it must never reach SSE (live or replay).
      data: this.stripShareData(data),
    };

    void this.bus.publish(vaultFanoutChannel(orgId), event);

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
    const slot = this.acquire(orgId);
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
   * svc-22-F3: once a slot's subscriber set is empty, reap the slot entry to
   * prevent monotonic Map growth across the service lifetime — now after
   * {@link SLOT_RETENTION_MS} rather than on the next tick, so a reconnecting
   * wizard can still replay from the buffer, and so a rotation that outlives a
   * brief disconnect does not churn a Redis SUBSCRIBE/UNSUBSCRIBE pair per
   * reconnect. Reaping also releases the org's Redis subscription.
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

    if (slot.subscribers.size === 0) this.scheduleReap(orgId, slot);
  }

  /** Live local subscribers for `orgId` — for tests and diagnostics. */
  localSubscriberCount(orgId: string): number {
    return this.slots.get(orgId)?.subscribers.size ?? 0;
  }

  async onApplicationShutdown(): Promise<void> {
    for (const [orgId, slot] of this.slots) {
      for (const timer of slot.heartbeats.values()) clearInterval(timer);
      slot.heartbeats.clear();
      if (slot.reapTimer) clearTimeout(slot.reapTimer);
      slot.busSub.unsubscribe();
      this.slots.delete(orgId);
    }
    return Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Get (or open) this pod's slot for `orgId`, cancelling a pending reap so a
   * reconnect inside the retention window keeps the already-populated buffer
   * instead of starting from empty.
   */
  private acquire(orgId: string): OrgBusSlot {
    const existing = this.slots.get(orgId);
    if (existing) {
      if (existing.reapTimer) {
        clearTimeout(existing.reapTimer);
        existing.reapTimer = null;
      }
      return existing;
    }

    const slot: OrgBusSlot = {
      buffer: new CircularBuffer<VaultEvent>(CIRCULAR_BUFFER_CAPACITY),
      subscribers: new Set(),
      heartbeats: new Map(),
      reapTimer: null,
      busSub: this.bus.subscribe<VaultEvent>(vaultFanoutChannel(orgId), (event) => {
        this.deliverLocal(orgId, event);
      }),
    };
    this.slots.set(orgId, slot);
    return slot;
  }

  private scheduleReap(orgId: string, slot: OrgBusSlot): void {
    if (slot.reapTimer) return;
    slot.reapTimer = setTimeout(() => {
      const current = this.slots.get(orgId);
      // Re-check: a subscribe() could have raced in and cancelled/replaced this.
      if (!current || current !== slot || current.subscribers.size > 0) return;
      this.slots.delete(orgId);
      current.busSub.unsubscribe();
    }, SLOT_RETENTION_MS);
  }

  /**
   * Write one event to this pod's live subscribers for `orgId` and append it to
   * the replay buffer. Fed by the bus subscription in {@link acquire} — NOT by
   * `publish`, which reaches every pod's copy of this method instead of only the
   * publishing pod's, which is the defect this surface was converted to fix.
   */
  private deliverLocal(orgId: string, event: VaultEvent): void {
    const slot = this.slots.get(orgId);
    if (!slot) return;

    // The channel already partitions by org, so this can only trip on a
    // mis-published frame — drop rather than deliver another tenant's event.
    if (event.orgId !== orgId) {
      this.logger.warn(`vault event dropped: orgId mismatch on ${vaultFanoutChannel(orgId)}`);
      return;
    }

    const wire = this.toWireFormat(event);

    // Live delivery — metadata only (shares stripped by publish(), upstream of the wire).
    for (const res of slot.subscribers) {
      if (!res.writableEnded) {
        res.write(wire);
      }
    }

    // Buffer storage — same metadata-only event used for replay.
    slot.buffer.push(event);
  }

  private toWireFormat(event: VaultEvent): string {
    return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...event.data, timestamp: event.timestamp })}\n\n`;
  }

  /**
   * Return a copy of the event data with the `shares` field removed. Share
   * material is delivered ONLY in HTTP response bodies, never over SSE, so it is
   * stripped before an event is published — which means it never enters the
   * fan-out channel, and therefore never reaches any pod's buffer or wire.
   */
  private stripShareData(data: Record<string, unknown>): Record<string, unknown> {
    if (!('shares' in data)) return data;
    const { shares: _shares, ...rest } = data;
    void _shares; // intentionally discarded — never goes on the wire
    return rest;
  }
}
