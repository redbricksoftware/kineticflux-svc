import { type CustomDecorator, HttpException, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';

export const WORKS_WITHOUT_REDIS = 'rateLimit:worksWithoutRedis';

/**
 * For a route that has to answer while Redis, which counts the requests, is down:
 * the call then goes through uncounted. While Redis works the limit applies as usual.
 * Never for a route that checks a password, a token or a key.
 */
export const WorksWithoutRedis = (): CustomDecorator => SetMetadata(WORKS_WITHOUT_REDIS, true);

/** The global rate limit. A request that cannot be counted is refused, except on {@link WorksWithoutRedis} routes. */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  private readonly log = new Logger(RateLimitGuard.name);

  protected override async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    try {
      return await super.handleRequest(request);
    } catch (err) {
      // An HttpException is the limit itself.
      if (err instanceof HttpException || !this.reflector.get<boolean | undefined>(WORKS_WITHOUT_REDIS, request.context.getHandler())) throw err;
      this.log.warn(`rate limit skipped, Redis did not answer: ${err instanceof Error ? err.message : String(err)}`);
      return true;
    }
  }
}
