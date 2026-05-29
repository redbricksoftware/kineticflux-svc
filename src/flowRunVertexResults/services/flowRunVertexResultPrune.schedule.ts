import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Redis } from 'ioredis';
import { FlowRunVertexResultService } from './flowRunVertexResult.service.js';

export const VERTEX_RESULT_RETENTION_DAYS_TOKEN = 'VERTEX_RESULT_RETENTION_DAYS';
export const VERTEX_RESULT_PRUNE_REDIS_TOKEN = 'VERTEX_RESULT_PRUNE_REDIS';

const PRUNE_LOCK_KEY = 'kf:cron:flow-run-vertex-result-prune';
const PRUNE_LOCK_TTL_S = 3600; // 1 hour

/**
 * Daily prune cron for `flow_run_vertex_results`. Pattern mirrored from
 * `SecretAccessLogPruneSchedule`. Multi-pod safe via a Redis SETNX lock so
 * only one svc replica runs the DELETE per day.
 *
 * Per spec §5: 90 days default retention, configurable via
 * `VERTEX_RESULT_RETENTION_DAYS` env var (clamped 7..730).
 */
@Injectable()
export class FlowRunVertexResultPruneSchedule {
  private readonly logger = new Logger(FlowRunVertexResultPruneSchedule.name);

  constructor(
    private readonly svc: FlowRunVertexResultService,
    @Inject(VERTEX_RESULT_RETENTION_DAYS_TOKEN) private readonly retentionDays: number,
    @Inject(VERTEX_RESULT_PRUNE_REDIS_TOKEN) private readonly redis: Redis,
  ) {}

  /**
   * Spec §5.1 says "daily at 3am". The Redis SETNX lock guarantees exactly
   * one pod runs the DELETE per 1-hour window — the cron firing on multiple
   * pods is fine; whichever pod gets the lock first runs, the rest no-op.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'flow-run-vertex-result-prune' })
  async run(): Promise<void> {
    await this.runOnce();
  }

  /** Pulled out so tests can call without waiting for cron. */
  async runOnce(): Promise<{ acquired: boolean; deleted: number }> {
    const acquired = await this.acquireLock();
    if (!acquired) {
      this.logger.log('prune skipped — another pod holds the lock');
      return { acquired: false, deleted: 0 };
    }
    try {
      const deleted = await this.svc.pruneOlderThanDays(this.retentionDays);
      this.logger.log(`pruned ${deleted} flow_run_vertex_results rows older than ${this.retentionDays} days`);
      return { acquired: true, deleted };
    } catch (err) {
      this.logger.error(`prune failed: ${(err as Error).message}`);
      return { acquired: true, deleted: 0 };
    }
  }

  private async acquireLock(): Promise<boolean> {
    // SET key value NX EX ttl returns 'OK' on success, null if the key exists.
    const result = await this.redis.set(PRUNE_LOCK_KEY, String(Date.now()), 'EX', PRUNE_LOCK_TTL_S, 'NX');
    return result === 'OK';
  }
}

/** Clamps the env-var-supplied retention into the spec-defined band [7, 730]. */
export function clampRetentionDays(raw: string | undefined): number {
  const n = Number(raw ?? 90);
  if (!Number.isFinite(n) || n <= 0) return 90;
  return Math.min(730, Math.max(7, Math.trunc(n)));
}
