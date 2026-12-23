import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import { WORKER_HEALTH_KEY_PREFIX, scanHealthKeyIds } from './runnerHealthKeys.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class RunnerPoolProbe implements HealthProbe {
  readonly id = 'runner-pool';
  readonly kind = 'service' as const;
  readonly displayName = 'Runner pool';
  constructor(@Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis) {}
  async probe(): Promise<ProbeResult> {
    // The prefix comes from WORKER_HEALTH_KEY_PREFIX, the env var that IS the
    // cross-package contract (RUN-ARCH-001). It used to be inlined here, so an
    // override set on the runner — the whole reason the var exists, keeping two
    // environments on one Redis from cross-counting each other's workers — left
    // this SCAN matching nothing and reported a healthy pool as down.
    let workerIds: string[];
    try {
      workerIds = await scanHealthKeyIds(this.redis, WORKER_HEALTH_KEY_PREFIX);
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
    if (workerIds.length === 0) return { status: 'down', errorSummary: 'no live workers', detail: { workersAlive: 0, workerIds } };
    return { status: 'up', detail: { workersAlive: workerIds.length, workerIds } };
  }
}
