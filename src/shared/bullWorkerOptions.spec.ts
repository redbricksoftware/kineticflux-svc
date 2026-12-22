import 'reflect-metadata';
import { TriggerPollProcessor } from '../triggers/processors/triggerPoll.processor.js';
import { UsageRetryProcessor } from '../runEvents/processors/usage-retry.processor.js';
import { WebhookDeliveryProcessor } from '../webhookOutbound/processors/webhookDelivery.processor.js';
import { REDIS_SOCKET_TIMEOUT_MS } from './redisClientFactory.js';

/** The key `BullMetadataAccessor` reads to build the worker. */
const WORKER_METADATA = 'bullmq:worker_metadata';

describe('locks of our BullMQ workers (runner-185-01)', () => {
  // At BullMQ's own 30 s, renewed every 15 s, one renewal lost with a frozen connection
  // is enough: another pod starts the job again while the first still works on it.
  it.each([TriggerPollProcessor, UsageRetryProcessor, WebhookDeliveryProcessor])('%p renews its lock in time after a frozen connection', (processor) => {
    const options = Reflect.getMetadata(WORKER_METADATA, processor) as { lockDuration: number; lockRenewTime: number; maxStalledCount: number };
    expect(options.lockRenewTime + REDIS_SOCKET_TIMEOUT_MS + 5_000).toBeLessThan(options.lockDuration - 15_000);
    // A job whose fetch was lost is active with nobody working on it until then.
    expect(options.lockDuration).toBeLessThanOrEqual(60_000);
    expect(options.maxStalledCount).toBeGreaterThan(1);
  });
});
