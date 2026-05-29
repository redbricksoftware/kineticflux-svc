import type { Provider } from '@nestjs/common';
import { Redis } from 'ioredis';

export const HEALTH_REDIS_TOKEN = Symbol('HEALTH_REDIS');

export const healthRedisProvider: Provider = {
  provide: HEALTH_REDIS_TOKEN,
  useFactory: () =>
    new Redis(process.env.HEALTH_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: null,
      lazyConnect: false,
    }),
};
