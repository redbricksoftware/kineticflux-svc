import { Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events';
import { SHARED_RUN_EVENTS_STREAM_KEY } from './runEvents.service.js';
import { xreadgroup, xack } from './redisStreamHelpers.js';
import { SSE_BRIDGE_REDIS_CLIENT, XGROUP_CREATE_TIMEOUT_MS, isRunEventsConsumerEnabled } from '../runEvents.constants.js';
import { withTimeout } from '../../shared/withTimeout.js';
import { runEventForViewers } from './runEventForViewers.js';

export const PUBLISH_REDIS_CLIENT = 'PUBLISH_REDIS_CLIENT';

/** Sentinel distinguishing "XGROUP CREATE hit the boot deadline" from its `void` success. */
const XGROUP_CREATE_TIMED_OUT = Symbol('xgroup-create-timed-out');

/** For each content block. The trace of the steps keeps the whole one, for after the run. (runner-255-01) */
const MAX_BLOCK_BYTES = 256 * 1024;
/** Where a block has what a step received, gave or said. */
const BLOCK_CONTENT = ['text', 'toolInput', 'output', 'payload', 'message'];

/**
 * The beginning of a text, up to a whole character.
 *
 * The runner has the same code in engine/content-blocks/shorten.ts, for log lines: change both.
 */
function shortenText(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  // 10xxxxxx is a byte within a character.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end);
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null');
/** Less than this is not worth to be kept of a list, an object or a text. */
const MIN_PART_BYTES = 16;

/**
 * As much of a JSON value as fits: the beginning of a text and of a list, and of an object
 * everything small and a part of the smallest entry that does not fit. `undefined` when
 * nothing of it does.
 */
function shortenJson(value: unknown, maxBytes: number): unknown {
  if (jsonBytes(value) <= maxBytes) return value;
  if (maxBytes < MIN_PART_BYTES) return undefined;
  if (typeof value === 'string') {
    let cut = shortenText(value, maxBytes - 2);
    // A character with an escape takes more room in JSON than in the text.
    for (let size = jsonBytes(cut); size > maxBytes; size = jsonBytes(cut)) {
      cut = shortenText(cut, Math.min(Math.floor((Buffer.byteLength(cut) * maxBytes) / size), Buffer.byteLength(cut) - 1));
    }
    return cut;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  let left = maxBytes - 2;
  if (Array.isArray(value)) {
    const kept: unknown[] = [];
    for (const item of value as unknown[]) {
      const part = shortenJson(item, left - 1);
      // The last row of a long table would only look as if it had gaps.
      if (part !== undefined && (part === item || left > maxBytes / 2)) kept.push(part);
      if (part === undefined || part !== item) break;
      left -= jsonBytes(item) + 1;
    }
    return kept;
  }
  const entries = Object.entries(value as Record<string, unknown>).map(([key, item]) => ({ key, item, keyBytes: jsonBytes(key) + 2, bytes: jsonBytes(item) }));
  const kept = new Map<string, unknown>();
  for (const { key, item, keyBytes } of [...entries].sort((a, b) => a.bytes - b.bytes)) {
    const part = shortenJson(item, left - keyBytes);
    if (part !== undefined) kept.set(key, part);
    if (part === undefined || part !== item) break;
    left -= jsonBytes(item) + keyBytes;
  }
  // In their order.
  return Object.fromEntries(entries.filter(({ key }) => kept.has(key)).map(({ key }) => [key, kept.get(key)]));
}

/**
 * The event with a shorter block when that is too large to go to every viewer. To be called
 * once the secrets are hidden, so that none is cut in two.
 */
function withShortBlock(payload: string): string {
  if (Buffer.byteLength(payload) <= MAX_BLOCK_BYTES) return payload;
  const event = JSON.parse(payload) as { block?: Record<string, unknown> };
  if (typeof event.block !== 'object' || event.block === null) return payload;
  const block = { ...event.block };
  let originalBytes = 0;
  for (const name of BLOCK_CONTENT) {
    if (jsonBytes(block[name]) <= MAX_BLOCK_BYTES) continue;
    originalBytes += jsonBytes(block[name]);
    block[name] = shortenJson(block[name], MAX_BLOCK_BYTES);
  }
  if (originalBytes === 0) return payload;
  return JSON.stringify({ ...event, block: { ...block, shortened: { originalBytes } } });
}

/**
 * StreamToPubSubBridge reads from the shared `kf:run-events` Redis Stream via
 * a dedicated consumer group (`sse-bridge`) and publishes each event to a
 * per-run pub/sub channel (`kf:run:<runId>`).
 *
 * Motivation: SSE clients currently XREAD the shared stream and filter by
 * runId in-process. At scale, every SSE connection scans ALL events. By
 * publishing to per-run channels here, SSE gateways can SUBSCRIBE to only
 * the channel they care about — O(1) per event delivery regardless of how
 * many concurrent runs are active.
 *
 * Consumer group: `sse-bridge` — separate from the persistence consumer
 * group (`vertex-results-persistence`) so the two pipelines advance their
 * cursors independently. Each event is processed exactly once per group.
 *
 * Self-healing: NOGROUP errors (stream or group deleted at runtime) are
 * caught inline; the group is recreated and the poll resumes on the next tick.
 */
@Injectable()
export class StreamToPubSubBridge implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StreamToPubSubBridge.name);
  private readonly streamKey = SHARED_RUN_EVENTS_STREAM_KEY;
  private readonly groupName = 'sse-bridge';
  private readonly consumerName = `bridge-${process.pid}`;
  private running = false;

  constructor(
    @Inject(SSE_BRIDGE_REDIS_CLIENT) private readonly streamRedis: Redis,
    @Inject(PUBLISH_REDIS_CLIENT) private readonly publishRedis: Redis,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!isRunEventsConsumerEnabled()) {
      return;
    }
    // Ensure the consumer group exists before the poll loop starts.
    //
    // RES-SVC-2: bounded. See XGROUP_CREATE_TIMEOUT_MS for why an unbounded
    // await here is a silent boot hang rather than a crash — Nest runs
    // onModuleInit inside app.init(), before listen() binds the port.
    // Continuing without the group is safe: poll()'s NOGROUP branch below
    // recreates it on the first tick after Redis returns, and the bridge is
    // best-effort fan-out (the durable pipeline is the persistence consumer).
    // A rejection before the deadline still throws; one after it is discarded
    // by withTimeout (see its doc + spec) rather than crashing the process.
    const groupInit = await withTimeout<void | typeof XGROUP_CREATE_TIMED_OUT>(this.ensureGroupExists(), XGROUP_CREATE_TIMEOUT_MS, () => XGROUP_CREATE_TIMED_OUT);
    if (groupInit === XGROUP_CREATE_TIMED_OUT) {
      this.logger.warn('kf_xgroup_create_timed_out', {
        stream: this.streamKey,
        group: this.groupName,
        timeoutMs: XGROUP_CREATE_TIMEOUT_MS,
        detail: 'XGROUP CREATE did not settle before the boot deadline (Redis unreachable?) — continuing so the HTTP port still binds; poll() recreates the group on NOGROUP',
      });
    }
    this.running = true;
    void this.pollLoop();
  }

  /**
   * Idempotent XGROUP CREATE. MKSTREAM creates the stream if absent; BUSYGROUP
   * means the group already exists (normal on any restart, and the expected
   * outcome when a sibling replica won the race to recreate it) and is safely
   * swallowed. Any other error propagates.
   */
  private async ensureGroupExists(): Promise<void> {
    try {
      await this.streamRedis.xgroup('CREATE', this.streamKey, this.groupName, '$', 'MKSTREAM');
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes('BUSYGROUP')) throw err;
    }
  }

  onModuleDestroy(): void {
    this.running = false;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.poll();
      } catch (err) {
        this.logger.error('Bridge poll error', (err as Error).message);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }

  /**
   * Single XREADGROUP call. Publishes each parseable event to its run channel
   * and ACKs all entries (parseable or not) so the pending list stays clean.
   * Unparseable events are warned and ACKed rather than left to block the
   * pending list — the persistence consumer's reaper handles durability for
   * important events; the bridge is best-effort fan-out.
   */
  async poll(): Promise<void> {
    let result: Array<[string, Array<[string, string[]]>]> | null;
    try {
      result = await xreadgroup(this.streamRedis, this.groupName, this.consumerName, this.streamKey, 100, 5000);
    } catch (err) {
      if ((err as Error).message?.includes('NOGROUP')) {
        // svc-31-F3: the self-heal xgroup CREATE swallows BUSYGROUP exactly as
        // onModuleInit does. Without it, two bridge replicas racing to recreate
        // the group after a stream/group deletion could both hit NOGROUP, then
        // the second one would receive BUSYGROUP from the CREATE, which would
        // propagate up to pollLoop's catch and stall that replica for 1 s.
        // Shared with onModuleInit via ensureGroupExists() so the two can't drift.
        await this.ensureGroupExists();
        return;
      }
      throw err;
    }

    if (!result) return; // BLOCK timeout — nothing to process

    const entries = result[0][1];
    const ackIds: string[] = [];

    for (const [id, fields] of entries) {
      const eventIdx = fields.indexOf('event');
      if (eventIdx === -1) {
        this.logger.warn(`Bridge: entry ${id} missing 'event' field; ACKing to drop`);
        ackIds.push(id);
        continue;
      }
      const rawPayload = fields[eventIdx + 1];
      try {
        const parsed = JSON.parse(rawPayload) as { runId?: string };
        // svc-31-F2 / svc-30-F7: guard against a missing or non-string runId.
        // Without this check, a parseable event that omits runId would publish to
        // runEventsChannel(undefined) === 'kf:run:undefined' — a bogus channel that
        // silently discards the event and, under a flood of such events, could be
        // used to enqueue many ACKed-but-misrouted entries.  Warn-and-ACK instead
        // so the entry is removed from the pending list without fan-out.
        if (typeof parsed.runId !== 'string' || parsed.runId.length === 0) {
          this.logger.warn(`Bridge: entry ${id} missing or empty runId — ACKing without publishing`);
          ackIds.push(id);
          continue;
        }
        // §9.3 layer 3: defense-in-depth secret redaction backstop before publishing.
        // Pattern-only backstop; the runner's emit-path redaction (with the run's
        // resolved secretValues) is the PRIMARY gate. A custom non-prefixed secret
        // relies on that first pass — svc has no secretValues so only vendor-prefixed
        // formats are caught here. Follow-up R1-FU1: propagate secretValues to svc.
        // SEC-B-01: mask KF-tier served provider/model in usage[] — see
        // maskKfTierUsageIdentity's doc comment for why this is a read-path-only
        // redaction (billing fidelity is untouched upstream of this point).
        const safePayload = withShortBlock(runEventForViewers(rawPayload));
        await this.publishRedis.publish(runEventsChannel(parsed.runId), safePayload);
      } catch {
        this.logger.warn(`Bridge: unparseable event at ${id}`);
      }
      ackIds.push(id);
    }

    if (ackIds.length > 0) {
      await xack(this.streamRedis, this.streamKey, this.groupName, ...ackIds);
    }
  }
}
