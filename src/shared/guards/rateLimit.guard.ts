import { type CustomDecorator, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { ThrottlerException, ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';
import { countDefaultLimitLocallyWithoutRedis } from '../throttlerRedisStorage.js';

export const WORKS_WITHOUT_REDIS = 'rateLimit:worksWithoutRedis';

/**
 * For a route that has to answer while Redis, which counts the requests, is down:
 * the call then goes through uncounted. While Redis works the limit applies as usual.
 * Never for a route that checks a password, a token or a key.
 */
export const WorksWithoutRedis = (): CustomDecorator => SetMetadata(WORKS_WITHOUT_REDIS, true);

/**
 * The global rate limit. While Redis is down each server counts the default limit
 * by itself, so that people can go on working (D42, svc-916-01). A route with a
 * limit of its own is refused with 503 then, except when it is marked with
 * {@link WorksWithoutRedis} or counts locally as well.
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  private readonly log = new Logger(RateLimitGuard.name);

  protected override async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    const { limit, throttler } = request;
    const generateKey = limit === throttler.limit ? countDefaultLimitLocallyWithoutRedis : request.generateKey;
    try {
      return await super.handleRequest({ ...request, generateKey });
    } catch (err) {
      if (err instanceof ThrottlerException || !this.reflector.get<boolean | undefined>(WORKS_WITHOUT_REDIS, request.context.getHandler())) throw err;
      this.log.warn(`rate limit skipped, Redis did not answer: ${err instanceof Error ? err.message : String(err)}`);
      return true;
    }
  }
}
