import { Injectable, Logger, OnModuleInit, OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { makeRedisClient } from '../../shared/redisClientFactory.js';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { AlertService } from './alerts.service.js';

/**
 * Redis Pub/Sub channel published by the worker-side `RedisRateLimiter` when
 * utilization crosses the alert threshold. Must match
 * `runner/src/worker/rateLimit.ts` — `RATE_LIMIT_ALERT_CHANNEL`.
 */
export const RATE_LIMIT_ALERT_CHANNEL = 'kf:rateLimit.alertHigh';

/**
 * Shape of the JSON payload published by the runner.
 * Mirrors `RateLimitAlertPayload` in `runner/src/worker/rateLimit.ts`.
 */
interface RateLimitAlertPayload {
  organizationId: string;
  vendor: string;
  limitName: string;
  utilizationPct: number;
  current: number;
  max: number;
  observedAt: string; // ISO
}

function isValidPayload(v: unknown): v is RateLimitAlertPayload {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as Record<string, unknown>;
  return (
    typeof obj['organizationId'] === 'string' &&
    typeof obj['vendor'] === 'string' &&
    typeof obj['limitName'] === 'string' &&
    typeof obj['utilizationPct'] === 'number' &&
    typeof obj['current'] === 'number' &&
    typeof obj['max'] === 'number' &&
    typeof obj['observedAt'] === 'string'
  );
}

/**
 * Subscribes to the Redis Pub/Sub channel `kf:rateLimit.alertHigh` and
 * persists a `RATE_LIMIT_HIGH` Alert row via `AlertService.create` for each
 * valid message.
 *
 * Architecture note: the worker cannot call svc's `AlertService` directly
 * (different process). Redis Pub/Sub is the lightest cross-process bridge for
 * fire-and-forget alerting that doesn't need replay (the 15-min debounce
 * key in the runner prevents spam; we accept a lost alert on subscriber restart).
 *
 * Debounce: `AlertService.create` applies its own 5-minute in-process merge
 * window on top of the runner's 15-minute Redis debounce — the two are
 * complementary.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-rate-limit-instrumentation-design.md §9
 */
@Injectable()
export class RateLimitAlertSubscriberService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(RateLimitAlertSubscriberService.name);
  private subscriber: Redis | null = null;
  private started = false;

  constructor(private readonly alerts: AlertService) {}

  async onModuleInit(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
    // Pub/Sub requires a dedicated connection — the subscribed client cannot
    // be used for other commands. We create a sibling of the queue connection
    // (same pattern as `runEvents.module.ts` and `cancelSubscriber.ts`).
    this.subscriber = makeRedisClient('RateLimitAlertSubscriber', redisUrl, { maxRetriesPerRequest: null });

    // svc-02-F5: attach error listener so Redis connection errors are logged
    // rather than surfacing as unhandled EventEmitter 'error' events.
    this.subscriber.on('error', (err: Error) => {
      this.log.warn('rateLimit.alertHigh subscriber Redis error', { err: err.message });
    });

    this.subscriber.on('message', (channel: string, message: string) => {
      if (channel !== RATE_LIMIT_ALERT_CHANNEL) return;
      void this.handleMessage(message);
    });

    try {
      await this.subscriber.subscribe(RATE_LIMIT_ALERT_CHANNEL);
      this.log.log(`subscribed to ${RATE_LIMIT_ALERT_CHANNEL}`);
    } catch (err) {
      this.log.warn(`failed to subscribe to ${RATE_LIMIT_ALERT_CHANNEL}: ${(err as Error).message}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.subscriber) {
      try {
        await this.subscriber.quit();
      } catch {
        /* ignore */
      }
      this.subscriber = null;
    }
  }

  /**
   * Parse and persist one alert message. Malformed JSON and invalid shape are
   * logged at WARN and dropped — the publisher is internal and can be fixed.
   */
  async handleMessage(raw: string): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      this.log.warn(`rateLimit.alertHigh: malformed JSON — ${(err as Error).message}; dropping`);
      return;
    }

    if (!isValidPayload(payload)) {
      this.log.warn('rateLimit.alertHigh: unexpected payload shape; dropping', { payload });
      return;
    }

    try {
      await this.alerts.create({
        organizationId: payload.organizationId,
        kind: AlertKindENUM.RATE_LIMIT_HIGH,
        severity: AlertSeverityENUM.WARNING,
        title: `Rate limit at ${payload.utilizationPct}% — ${payload.vendor} ${payload.limitName}`,
        body: JSON.stringify({
          vendor: payload.vendor,
          limitName: payload.limitName,
          utilizationPct: payload.utilizationPct,
          current: payload.current,
          max: payload.max,
          observedAt: payload.observedAt,
        }),
        source: AlertSourceENUM.CONNECTOR,
        // sourceId = vendor string (per AlertSourceENUM.CONNECTOR convention in the spec)
        sourceId: payload.vendor,
        impact: {
          utilizationPct: payload.utilizationPct,
          current: payload.current,
          max: payload.max,
          observedAt: payload.observedAt,
          vendor: payload.vendor,
          limitName: payload.limitName,
        },
        // AlertService's own 5-min merge window acts as a second debounce layer.
        // The runner's 15-min Redis debounce is the primary gate.
        debounceMs: 5 * 60 * 1000,
      });
      this.log.log(`RATE_LIMIT_HIGH alert persisted — org=${payload.organizationId} vendor=${payload.vendor} limitName=${payload.limitName} utilization=${payload.utilizationPct}%`);
    } catch (err) {
      this.log.warn('rateLimit.alertHigh: AlertService.create failed; dropping', { err: (err as Error).message, organizationId: payload.organizationId, vendor: payload.vendor });
    }
  }
}
