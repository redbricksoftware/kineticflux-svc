// svc/src/platform/guards/metricsScrape.guard.ts
import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { StringUtil } from '../../utils/string.util.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';

/**
 * Guards `GET /admin/queue-metrics/prometheus` — the Prometheus scrape target
 * (ARCH-046, SSE-scaling ADR §5 sub-option M1).
 *
 * Deliberately NOT `InternalRunnerGuard`: this is a read-only GET with no
 * body, so there is nothing to replay and the HMAC/nonce machinery buys
 * nothing — a constant-time bearer-token compare is the whole contract.
 *
 * `METRICS_SCRAPE_TOKEN` MUST be a secret distinct from `SVC_INTERNAL_TOKEN`
 * and `JWT_ACCESS_SECRET` — never derive or default it from either. This repo
 * already paid for the cross-domain-key-reuse lesson once (ASMISC-17 removed
 * exactly that kind of `?? JWT_ACCESS_SECRET` fallback from
 * `AGENT_TOKEN_LOOKUP_SECRET`); a scraper's credential must not double as a
 * key that unlocks anything else.
 *
 * Same fail-safe posture as `deriveLookupKey` (agentAuth.service.ts): in a
 * deployed environment (production/staging, via `isDeployedEnv()`) an unset
 * token means the route refuses ALL requests. Only an explicit, normalized
 * dev/test NODE_ENV falls back to a fixed local default so local Prometheus
 * scraping works without extra env.
 *
 * This route is mounted with `@Public()` (queueMetrics.controller.ts) so it
 * bypasses the global AccessTokenGuard + PermissionsRESTGuard pipeline — a
 * Prometheus scraper carries no user JWT. This guard IS the route's auth. The
 * JSON route (`GET /admin/queue-metrics`) is unaffected — it keeps its own
 * AccessTokenGuard + PermissionsRESTGuard + PlatformAdminGuard stack.
 */
@Injectable()
export class MetricsScrapeGuard implements CanActivate {
  private readonly logger = new Logger(MetricsScrapeGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      ip?: string;
    }>();

    let expectedToken = process.env['METRICS_SCRAPE_TOKEN'];
    if (StringUtil.isUndefinedOrBlank(expectedToken)) {
      if (isDeployedEnv()) {
        this.logger.warn('METRICS_SCRAPE_TOKEN is not configured — prometheus scrape endpoint rejects all requests');
        throw new UnauthorizedException('Metrics scrape endpoint not configured');
      }
      expectedToken = 'dev-metrics-scrape-token';
    }

    const authHeader = request.headers['authorization'];
    const rawHeader = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!rawHeader || !rawHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or malformed Authorization header');
    }

    const token = rawHeader.slice('Bearer '.length).trim();
    const tokenBuf = Buffer.from(token);
    const expectedBuf = Buffer.from(expectedToken as string);
    if (tokenBuf.length !== expectedBuf.length || !timingSafeEqual(tokenBuf, expectedBuf)) {
      this.logger.warn(`MetricsScrapeGuard: invalid token from ${request.ip ?? 'unknown'}`);
      throw new UnauthorizedException('Invalid metrics scrape token');
    }

    return true;
  }
}
