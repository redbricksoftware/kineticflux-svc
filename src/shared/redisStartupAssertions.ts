import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';

/**
 * Refuse to boot in production OR staging if REDIS_URL appears to be
 * publicly bound. Matches the auth-secret gate (isProductionLike) so
 * staging exercises the same fail-fast controls as production.
 * (XC-jwt-cors-cookies-F2)
 */
export function assertRedisNotPublic(): void {
  if (!isProductionLike()) return;
  const { REDIS_URL = 'redis://localhost:6379', HEALTH_REDIS_URL, FANOUT_REDIS_URL } = process.env;
  for (const redisUrl of [REDIS_URL, HEALTH_REDIS_URL?.trim() || REDIS_URL, FANOUT_REDIS_URL?.trim() || REDIS_URL]) {
    const { hostname } = new URL(redisUrl);
    if (hostname === '0.0.0.0' || hostname === '*') {
      throw new Error('FATAL: REDIS_URL appears to be publicly bound (hostname is 0.0.0.0 or *). Refusing to boot.');
    }
  }
}
