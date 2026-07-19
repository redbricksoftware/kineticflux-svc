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
    // commandTimeout bounds BOTH in-flight and offline-queued commands (ioredis
    // arms the timer before the offline-queue push — Redis.js sendCommand
    // L352-353 vs L388). Without it, `maxRetriesPerRequest:null` + default
    // offlineQueue parks a command forever during a Redis blip, which is the
    // root of the SVC-BUG-228/211/213 poller/read-path hangs. SAFE to set here:
    // this client is PROBE/HEALTH-EXCLUSIVE (HealthStateService + health probes
    // only — no throttler, no BullMQ), so it does not touch the request path.
    // NEVER set commandTimeout on SHARED_REDIS_CLIENT or the BullMQ connection.
    return new Redis(url, { maxRetriesPerRequest: null, lazyConnect: false, commandTimeout: 3_000 });
  },
  inject: [ConfigService],
};
