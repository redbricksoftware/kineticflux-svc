import { setImmediate } from 'node:timers/promises';
import { Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events';
import { SHARED_RUN_EVENTS_STREAM_KEY } from './runEvents.service.js';
import { type StreamEntry, xreadgroupWithin, xack } from './redisStreamHelpers.js';
import { SSE_BRIDGE_REDIS_CLIENT, XGROUP_CREATE_TIMEOUT_MS, isRunEventsConsumerEnabled } from '../runEvents.constants.js';
import { withTimeout } from '../../shared/withTimeout.js';
import { isLargeEntry, runEventForLiveView } from './runEventForLiveView.js';

export const PUBLISH_REDIS_CLIENT = 'PUBLISH_REDIS_CLIENT';

/** Sentinel distinguishing "XGROUP CREATE hit the boot deadline" from its `void` success. */
const XGROUP_CREATE_TIMED_OUT = Symbol('xgroup-create-timed-out');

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
    let entries: StreamEntry[];
    try {
      entries = await xreadgroupWithin(this.streamRedis, this.groupName, this.consumerName, this.streamKey, 100, 5000, (err) => this.logger.warn(`Bridge: the rest of a batch could not be read: ${err.message}`));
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

    if (entries.length === 0) return; // BLOCK timeout — nothing to process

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
        const safePayload = runEventForLiveView(rawPayload, parsed);
        await this.publishRedis.publish(runEventsChannel(parsed.runId), safePayload);
        if (isLargeEntry([id, fields])) await setImmediate();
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
