import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class RedisHealthProbe implements HealthProbe {
  readonly id = 'redis-health';
  readonly kind = 'store' as const;
  readonly displayName = 'Redis (health)';
  constructor(@Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis) {}
  async probe(): Promise<ProbeResult> {
    try {
      const r: string = await this.redis.ping();
      return r === 'PONG' ? { status: 'up' } : { status: 'down', errorSummary: `unexpected ping reply: ${r}` };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
