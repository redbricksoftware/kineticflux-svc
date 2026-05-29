// svc/src/platform/health/services/healthPoller.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { ProbeResult } from '../probes/healthProbe.interface.js';
import { HealthStateService } from './healthState.service.js';
import { HealthTransitionWriterService } from './healthTransitionWriter.service.js';

const LOCK_KEY = 'kf:health:poller-leader';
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
    @Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis,
    @Inject('HEALTH_POLLER_POD_ID') private readonly podId: string,
  ) {}

  @Cron('*/10 * * * * *', { name: 'platform-health-poller' })
  async tick(): Promise<void> {
    await this.runOnce();
  }

  async runOnce(): Promise<void> {
    const acquired = await this.redis.set(LOCK_KEY, this.podId, 'PX', LOCK_TTL_MS, 'NX');
    if (acquired !== 'OK') return;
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
