// svc/src/platform/health/services/healthPoller.service.ts
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { withTimeout } from '../../../shared/withTimeout.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { ProbeResult } from '../probes/healthProbe.interface.js';
import { HealthStateService } from './healthState.service.js';
import { HealthTransitionWriterService } from './healthTransitionWriter.service.js';

// Lock name (namespaced to kf:leaderlock:<name> by the shared util).
const LOCK_NAME = 'health:poller-leader';
// TTL set comfortably above the 10s cron interval so the holder's per-tick
// renew always precedes expiry (SVC-BUG-210: the old 12s TTL with a non-renewing
// acquire meant the leader could not re-take its own still-live key, halving the
// cadence to ~20s). A crashed leader's key lapses after 30s and a peer takes over.
const LOCK_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
// Bound the leader-lock round-trip itself so a Redis blip on the SHARED client
// (which we deliberately do NOT reconfigure) can't hang the tick (R5).
const LOCK_RACE_TIMEOUT_MS = 3_000;

@Injectable()
export class HealthPollerService implements OnApplicationShutdown {
  private readonly log = new Logger('HealthPoller');

  constructor(
    private readonly registry: HealthProbeRegistry,
    private readonly state: HealthStateService,
    private readonly writer: HealthTransitionWriterService,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron('*/10 * * * * *', { name: 'platform-health-poller' })
  async tick(): Promise<void> {
    await this.runOnce();
  }

  /**
   * Release leadership on graceful shutdown so a redeploy hands the lock over
   * fast (next pod re-acquires immediately) instead of waiting out the 30s TTL.
   * We hold-and-renew across ticks and NEVER release mid-tick.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.leaderLock.release(LOCK_NAME);
  }

  async runOnce(): Promise<void> {
    // Sticky leader: the holder renews the lock each tick (acquireOrRenew) and
    // keeps leadership; peers see false and skip. Treat a Redis rejection OR a
    // >3s round-trip the same as "not leader" — skip this tick without an
    // unhandled rejection (R5; SHARED client config is left untouched, so this
    // per-call race is the only bound). (R5) Pre-aborted-signal note: withTimeout
    // is setTimeout-based with no AbortSignal, so no synchronous abort check is
    // needed here; if a signal is ever threaded, check signal.aborted first.
    const won = await withTimeout(this.leaderLock.acquireOrRenew(LOCK_NAME, LOCK_TTL_MS), LOCK_RACE_TIMEOUT_MS, () => false).catch(() => false);
    if (!won) return;
    const probes = this.registry.all();
    const results = await Promise.all(
      probes.map(async (probe) => {
        const start = Date.now();
        const res: ProbeResult = await withTimeout(probe.probe(), PROBE_TIMEOUT_MS, () => ({ status: 'down' as const, errorSummary: `probe timed out after ${PROBE_TIMEOUT_MS}ms` })).catch((err) => ({
          status: 'down' as const,
          errorSummary: (err as Error).message.slice(0, 200),
        }));
        const durationMs = Date.now() - start;
        if (res.status !== 'up') {
          this.log.log('kf_health_probe_duration_ms', { entityId: probe.id, status: res.status, durationMs });
        }
        return [probe, res] as const;
      }),
    );

    const now = new Date();
    for (const [probe, res] of results) {
      // WS-H fast-follow (SVC-BUG-228 minor): the probe-collection loop above
      // is guarded (withTimeout+.catch), but this record/write loop was not —
      // a reject here (e.g. a HEALTH_REDIS commandTimeout inside recordProbe)
      // propagated out of runOnce() and into the @Cron handler instead of
      // being skipped like every other failure mode in this tick. Restore
      // symmetry: log and move on to the next probe rather than aborting the
      // whole tick (and losing transitions already computed for other probes).
      try {
        const transition = await this.state.recordProbe(probe.id, res, now);
        if (transition) await this.writer.write(transition);
      } catch (err) {
        this.log.error('kf_health_record_failed', { entityId: probe.id, message: (err as Error)?.message });
      }
    }
  }
}
