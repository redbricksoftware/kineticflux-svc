import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

@Injectable()
export class RunnerPoolProbe implements HealthProbe {
  readonly id = 'runner-pool';
  readonly kind = 'service' as const;
  readonly displayName = 'Runner pool';
  constructor(@Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis) {}
  async probe(): Promise<ProbeResult> {
    const workerIds: string[] = [];
    try {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await this.redis.scan(cursor, 'MATCH', 'kf:health:worker:*', 'COUNT', 100);
        cursor = nextCursor;
        for (const k of keys) workerIds.push(k.replace('kf:health:worker:', ''));
      } while (cursor !== '0');
    } catch (err) {
      return { status: 'down', errorSummary: (err as Error).message.slice(0, 200) };
    }
    if (workerIds.length === 0) return { status: 'down', errorSummary: 'no live workers', detail: { workersAlive: 0, workerIds } };
    return { status: 'up', detail: { workersAlive: workerIds.length, workerIds } };
  }
}
