import { Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { runEventsChannel } from '@kineticflux/shared-dto/run-events';
import { SHARED_RUN_EVENTS_STREAM_KEY, STREAM_REDIS_CLIENT } from './runEvents.service.js';

export const PUBLISH_REDIS_CLIENT = 'PUBLISH_REDIS_CLIENT';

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
    @Inject(STREAM_REDIS_CLIENT) private readonly streamRedis: Redis,
    @Inject(PUBLISH_REDIS_CLIENT) private readonly publishRedis: Redis,
  ) {}

  onModuleInit(): void {
    this.running = true;
    void this.pollLoop();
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
      const xreadgroup = this.streamRedis.xreadgroup.bind(this.streamRedis) as (
        ...args: (string | number)[]
      ) => Promise<Array<[string, Array<[string, string[]]>]> | null>;
      result = await xreadgroup(
        'GROUP', this.groupName, this.consumerName,
        'BLOCK', '5000', 'COUNT', '100',
        'STREAMS', this.streamKey, '>',
      );
    } catch (err) {
      if ((err as Error).message?.includes('NOGROUP')) {
        await this.streamRedis.xgroup(
          'CREATE', this.streamKey, this.groupName, '$', 'MKSTREAM',
        );
        return;
      }
      throw err;
    }

    if (!result) return;

    const entries = result[0][1];
    const ackIds: string[] = [];

    for (const [id, fields] of entries) {
      const eventIdx = fields.indexOf('event');
      if (eventIdx === -1) {
        this.logger.warn(`Bridge: entry ${id} missing 'event' field; ACKing to drop`);
        ackIds.push(id);
        continue;
      }
      const payload = fields[eventIdx + 1];
      try {
        const parsed = JSON.parse(payload) as { runId: string };
        await this.publishRedis.publish(runEventsChannel(parsed.runId), payload);
      } catch {
        this.logger.warn(`Bridge: unparseable event at ${id}`);
      }
      ackIds.push(id);
    }

    if (ackIds.length > 0) {
      await (this.streamRedis as unknown as { xack: (...args: (string | number | string)[]) => Promise<number> })
        .xack(this.streamKey, this.groupName, ...ackIds);
    }
  }
}
