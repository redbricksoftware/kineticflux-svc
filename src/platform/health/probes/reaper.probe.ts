import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import { REAPER_HEALTH_KEY_PREFIX, scanHealthKeyIds } from './runnerHealthKeys.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

/**
 * Liveness of the runner's REAPER process (RES-RUN-11r, svc side).
 *
 * Orphan recovery depends entirely on the reaper: it is what returns runs whose
 * worker died to a terminal state. It had no health surface anywhere, so a dead
 * reaper loop looked exactly like "no crashes happened" — indistinguishable
 * until rows had been sitting in RUNNING long enough for someone to notice by
 * hand. This probe is the difference between that and an alert.
 *
 * The reaper writes `<REAPER_HEALTH_KEY_PREFIX>:<reaperId>` every 10s with a 30s
 * TTL, so a live reaper always has a key and a dead one disappears within 30s.
 * Deliberately a SEPARATE probe from {@link RunnerPoolProbe} rather than a
 * broader scan: that probe COUNTS what it finds as the worker pool, so folding
 * reaper keys in would inflate the pool by one per reaper.
 */
@Injectable()
export class ReaperProbe implements HealthProbe {
  readonly id = 'reaper';
  readonly kind = 'service' as const;
  readonly displayName = 'Run reaper';

  constructor(@Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis) {}

  async probe(): Promise<ProbeResult> {
    let reaperIds: string[];
    try {
      reaperIds = await scanHealthKeyIds(this.redis, REAPER_HEALTH_KEY_PREFIX);
    } catch (err) {
      // A Redis failure is 'down', matching every sibling probe: we cannot see
      // the reaper, and "cannot see" is not evidence it is alive.
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }

    if (reaperIds.length === 0) {
      return { status: 'down', errorSummary: 'no live reapers', detail: { reapersAlive: 0, reaperIds } };
    }
    return { status: 'up', detail: { reapersAlive: reaperIds.length, reaperIds } };
  }
}
