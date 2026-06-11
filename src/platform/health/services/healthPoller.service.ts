// svc/src/platform/health/services/healthPoller.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { ProbeResult } from '../probes/healthProbe.interface.js';
import { HealthStateService } from './healthState.service.js';
import { HealthTransitionWriterService } from './healthTransitionWriter.service.js';

// Lock name (namespaced to kf:leaderlock:<name> by the shared util).
const LOCK_NAME = 'health:poller-leader';
const LOCK_TTL_MS = 12_000;
const PROBE_TIMEOUT_MS = 5_000;

async function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([p.finally(() => clearTimeout(timer!)), t]);
  } finally {
    clearTimeout(timer!);
  }
}

@Injectable()
export class HealthPollerService {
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

  async runOnce(): Promise<void> {
    // Multi-pod safe: only the leader runs the probes this tick; the lock
    // auto-expires after LOCK_TTL_MS so a crashed leader doesn't wedge polling.
    // Treat a Redis rejection the same as "not acquired" — skip this tick.
    // RedisLeaderLockService docs: callers MUST .catch(() => false) so a Redis
    // outage doesn't flood the process with unhandled rejections (svc-26-F1).
    const acquired = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!acquired) return;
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
      const transition = await this.state.recordProbe(probe.id, res, now);
      if (transition) await this.writer.write(transition);
    }
  }
}
