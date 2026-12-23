import { Inject, Injectable, Logger } from '@nestjs/common';
import { WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { WEBHOOK_RATE_LIMIT_PER_MIN, webhookTriggerRateKey } from '../guards/webhook-rate-limit.guard.js';
import { WebhookDeliveryService, type RecordDeliveryArgs } from './webhookDelivery.service.js';

/** How many ignored events of a trigger take no room from the others, in a minute. More than one sender's address may send at all. */
export const IGNORED_EVENTS_PER_MIN = WEBHOOK_RATE_LIMIT_PER_MIN * 10;

/**
 * Events of a type that the author of the trigger did not select. A vendor sends all types that are
 * chosen on its side, so there can be many more of them than of the others.
 *
 * WebhookRateLimitGuard has counted the event before anybody knew what it is, among those that start
 * runs. It is taken out of that count here, or a flood of ignored events would get the selected ones
 * refused (svc-1001-02). Only one whose signature was right is taken out: the count is what
 * protects the address against everybody else, also of a trigger that asks for none (svc-1006-03). Above IGNORED_EVENTS_PER_MIN they stay counted.
 */
@Injectable()
export class WebhookIgnoredEvents {
  private readonly logger = new Logger(WebhookIgnoredEvents.name);

  constructor(
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly deliveries: WebhookDeliveryService,
  ) {}

  async ignore(event: Omit<RecordDeliveryArgs, 'result' | 'status' | 'flowRunId' | 'triggerId'> & { triggerId: string }): Promise<void> {
    let ignored = 0;
    try {
      if (event.verified) ignored = (await this.redis.eval(TAKE_OUT_LUA, 2, `kf:wh:trigger:${event.triggerId}:ignored`, webhookTriggerRateKey(event.triggerId), String(IGNORED_EVENTS_PER_MIN))) as number;
    } catch (err) {
      this.logger.warn(`An ignored event stays in the count of the trigger: ${(err as Error).message}`, { triggerId: event.triggerId });
    }
    // The table gets no more rows than before from one trigger.
    if (ignored > WEBHOOK_RATE_LIMIT_PER_MIN) return;
    await this.deliveries.record({ ...event, result: WebhookDeliveryResultENUM.EVENT_NOT_SELECTED, status: 200, flowRunId: null });
  }
}

/** The key of the guard may have ended since: a DECR would make a new one, without an end. */
const TAKE_OUT_LUA = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
if n <= tonumber(ARGV[1]) and tonumber(redis.call('GET', KEYS[2]) or '0') > 0 then redis.call('DECR', KEYS[2]) end
return n`;
