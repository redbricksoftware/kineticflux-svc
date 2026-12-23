import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { redisAddress } from './redisAddress.js';

/**
 * Refuse to boot in production OR staging if the URL of a Redis that svc uses appears
 * to be publicly bound. Matches the auth-secret gate (isProductionLike) so
 * staging exercises the same fail-fast controls as production.
 * (XC-jwt-cors-cookies-F2)
 *
 * In development as well, one that is no address: see redisAddress.
 */
export function assertRedisNotPublic(): void {
  const { REDIS_URL = 'redis://localhost:6379', ...env } = process.env;
  const own = { HEALTH_REDIS_URL: env.HEALTH_REDIS_URL, STREAM_REDIS_URL: env.STREAM_REDIS_URL, FANOUT_REDIS_URL: env.FANOUT_REDIS_URL };
  for (const [name, redisUrl] of Object.entries({ REDIS_URL, ...own })) {
    const { hostname } = new URL(redisAddress(redisUrl?.trim() || REDIS_URL, name));
    if (!isProductionLike()) continue;
    if (hostname === '0.0.0.0' || hostname === '*') {
      throw new Error(`FATAL: ${name} appears to be publicly bound (hostname is 0.0.0.0 or *). Refusing to boot.`);
    }
  }
}
