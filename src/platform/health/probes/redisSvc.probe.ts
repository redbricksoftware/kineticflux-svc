import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

export const REDIS_SVC_PROBE_TOKEN = Symbol('REDIS_SVC_PROBE');

@Injectable()
export class RedisSvcProbe implements HealthProbe {
  readonly id = 'redis-svc';
  readonly kind = 'store' as const;
  readonly displayName = 'Redis (svc)';
  constructor(@Inject(REDIS_SVC_PROBE_TOKEN) private readonly redis: Redis) {}
  async probe(): Promise<ProbeResult> {
    try {
      const r: string = await this.redis.ping();
      return r === 'PONG' ? { status: 'up' } : { status: 'down', errorSummary: `unexpected ping reply: ${r}` };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
