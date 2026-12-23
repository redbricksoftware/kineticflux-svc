import { setImmediate } from 'node:timers/promises';
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { RunEvent } from '@kineticflux/shared-dto';
import { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_TAIL_REDIS_CLIENT } from '../runEvents.constants.js';
import { isLargeEntry, runEventForLiveView } from './runEventForLiveView.js';
import { xread, xrevrange, type StreamEntry } from './redisStreamHelpers.js';

const BLOCK_MS = 5_000;
const READ_COUNT = 200;
const RETRY_MS = 1_000;

/** What a viewer that does not keep up may have waiting, before it has to read from Redis again. */
export const MAX_WAITING_EVENTS = 1_000;
export const MAX_WAITING_CHARS = 4 * 1024 * 1024;

/** One event of the stream, ready to be written to a browser. */
export interface RunEventFrame {
  id: string;
  type: string;
  frame: string;
}

/**
 * The entry as an SSE frame, or null when it is no event of a run that `isWanted`.
 *
 * §9.3 layer 3: defense-in-depth secret redaction backstop at the HTTP boundary.
 * Pattern-only backstop; the runner's emit-path redaction (with the run's resolved
 * secretValues) is the PRIMARY gate. A custom non-prefixed secret relies on that first
 * pass — svc has no secretValues so only vendor-prefixed formats are caught here.
 * Follow-up R1-FU1: propagate secretValues to svc.
 * SEC-B-01: mask KF-tier served provider/model in usage[] — see
 * maskKfTierUsageIdentity's doc comment (this is the direct-SSE sibling of
 * StreamToPubSubBridge's same fix; billing fidelity is untouched upstream).
 */
export function toRunEventFrame([id, fields]: StreamEntry, isWanted: (runId: string) => boolean): (RunEventFrame & { runId: string }) | null {
  const eventIdx = fields.indexOf('event');
  if (eventIdx === -1) return null;
  const payload = fields[eventIdx + 1];
  let parsed: RunEvent | null;
  try {
    parsed = JSON.parse(payload) as RunEvent | null;
  } catch {
    return null;
  }
  if (!parsed || !isWanted(parsed.runId)) return null;
  return { id, runId: parsed.runId, type: parsed.type, frame: `id: ${id}\nevent: ${parsed.type}\ndata: ${runEventForLiveView(payload, parsed)}\n\n` };
}

/** Whether stream id `a` comes after `b`. Both are `<ms>-<seq>`; '0' is the start. */
export function isLaterStreamId(a: string, b: string): boolean {
  const [aMs, aSeq = 0] = a.split('-').map(Number);
  const [bMs, bSeq = 0] = b.split('-').map(Number);
  return aMs === bMs ? aSeq > bSeq : aMs > bMs;
}

/** The new events of one run, for one viewer. */
export class RunEventsViewer {
  private waiting: RunEventFrame[] = [];
  private waitingChars = 0;
  private fellBehind = false;
  private wake: (() => void) | undefined;

  constructor(
    /** Settles once every later event reaches this viewer, with the id that they come after. */
    readonly start: Promise<string>,
    /** Has to be called when the viewer leaves. */
    readonly close: () => void,
  ) {}

  push(event: RunEventFrame): void {
    if (this.fellBehind) return;
    this.waiting.push(event);
    this.waitingChars += event.frame.length;
    if (this.waiting.length > MAX_WAITING_EVENTS || this.waitingChars > MAX_WAITING_CHARS) {
      this.fellBehind = true;
      this.clear();
    }
    this.wake?.();
  }

  /** Ends a `next()` that waits. */
  interrupt(): void {
    this.wake?.();
  }

  /**
   * The events since the last call; waits up to `timeoutMs` for the first. Empty when none
   * came. 'fell-behind' means that some were dropped: read the stream from the last known
   * id on, and call again.
   */
  async next(timeoutMs: number): Promise<RunEventFrame[] | 'fell-behind'> {
    if (this.waiting.length === 0 && !this.fellBehind) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
    if (this.fellBehind) {
      this.fellBehind = false;
      return 'fell-behind';
    }
    const events = this.waiting;
    this.clear();
    return events;
  }

  private clear(): void {
    this.waiting = [];
    this.waitingChars = 0;
  }
}

/**
 * Follows the shared run-events stream once per process, for all browser streams, and
 * hands each viewer the events of its run (svc-091-01).
 *
 * A blocking read holds up everything behind it on its connection. One read for each
 * viewer therefore needs a connection for each viewer, or lets the viewers wait for one
 * another. It would also make Redis send, and svc parse, every event once per viewer.
 *
 * It reads only while somebody watches.
 */
@Injectable()
export class RunEventsTailService implements OnModuleDestroy {
  private readonly logger = new Logger(RunEventsTailService.name);
  private readonly viewers = new Map<string, Set<RunEventsViewer>>();
  /** While the stream is followed: the id that it is followed from, and the last one read. */
  private started: Promise<string> | undefined;
  private cursor: string | undefined;
  private stopped = false;

  constructor(@Inject(RUN_EVENTS_TAIL_REDIS_CLIENT) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.stopped = true;
  }

  watch(runId: string): RunEventsViewer {
    const ofRun = this.viewers.get(runId) ?? new Set<RunEventsViewer>();
    this.viewers.set(runId, ofRun);
    this.started ??= new Promise((resolve) => void this.follow(resolve));
    const viewer = new RunEventsViewer(this.cursor === undefined ? this.started : Promise.resolve(this.cursor), () => {
      ofRun.delete(viewer);
      if (ofRun.size === 0 && this.viewers.get(runId) === ofRun) this.viewers.delete(runId);
    });
    ofRun.add(viewer);
    return viewer;
  }

  private async follow(started: (cursor: string) => void): Promise<void> {
    do {
      try {
        if (this.cursor === undefined) {
          // The newest entry, or '0' while the stream is empty.
          this.cursor = (await xrevrange(this.redis, RUN_EVENTS_STREAM_KEY, '+', '-', 1))[0]?.[0] ?? '0';
          started(this.cursor);
        }
        const result = await xread(this.redis, RUN_EVENTS_STREAM_KEY, this.cursor, READ_COUNT, BLOCK_MS);
        for (const entry of result?.[0][1] ?? []) {
          this.cursor = entry[0];
          this.deliver(entry);
          if (isLargeEntry(entry)) await setImmediate();
        }
      } catch (err) {
        if (this.stopped) break;
        this.logger.error('SSE stream read error — backing off before retry', { err: String(err) });
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    } while (this.viewers.size > 0 && !this.stopped);
    // In the same tick as the check, so the next viewer either was seen or starts anew.
    this.started = undefined;
    this.cursor = undefined;
  }

  private deliver(entry: StreamEntry): void {
    const event = toRunEventFrame(entry, (runId) => this.viewers.has(runId));
    if (!event) return;
    for (const viewer of this.viewers.get(event.runId) ?? []) viewer.push(event);
  }
}
