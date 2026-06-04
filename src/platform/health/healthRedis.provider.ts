import type { FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';

export const HEALTH_REDIS_TOKEN = Symbol('HEALTH_REDIS');

/**
 * Dedicated ioredis client for the health module's state hash and SSE
 * broadcaster. Uses ConfigService so a misconfigured environment fails at
 * boot (getOrThrow) rather than silently connecting to localhost:6379.
 * Prefers HEALTH_REDIS_URL for isolation; falls back to REDIS_URL.
 */
export const healthRedisProvider: FactoryProvider = {
  provide: HEALTH_REDIS_TOKEN,
  useFactory: (config: ConfigService) => {
    const url = config.get<string>('HEALTH_REDIS_URL') ?? config.getOrThrow<string>('REDIS_URL');
    return new Redis(url, { maxRetriesPerRequest: null, lazyConnect: false });
  },
  inject: [ConfigService],
};
