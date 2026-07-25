/**
 * SVC-SEC-081: the `webhooks-delivery` worker previously carried no
 * `@Processor` options at all (`@Processor('webhooks-delivery')`) — no
 * limiter, no explicit concurrency (defaults to serial/1) — so nothing
 * bounded queue-flood/worker-saturation risk. This asserts the REAL class
 * metadata NestJS reads at bootstrap (`WORKER_METADATA`, the same key
 * `BullMetadataAccessor.getWorkerOptionsMetadata` reads to build the actual
 * BullMQ Worker) carries a `{max,duration}` limiter — a precise check against
 * the decorator's own metadata contract, not a text-source approximation.
 */
import 'reflect-metadata';
import { WebhookDeliveryProcessor } from './webhookDelivery.processor.js';
import { WEBHOOK_DELIVERY_LIMITER_MAX, WEBHOOK_DELIVERY_LIMITER_DURATION_MS } from '../services/webhookOutboundRateLimit.js';

const WORKER_METADATA = 'bullmq:worker_metadata';

describe('WebhookDeliveryProcessor limiter (SVC-SEC-081)', () => {
  it('carries a queue-level {max,duration} limiter sourced from the env-tunable constants', () => {
    const workerOptions = Reflect.getMetadata(WORKER_METADATA, WebhookDeliveryProcessor) as { limiter?: { max: number; duration: number } } | undefined;
    expect(workerOptions?.limiter).toEqual({ max: WEBHOOK_DELIVERY_LIMITER_MAX, duration: WEBHOOK_DELIVERY_LIMITER_DURATION_MS });
  });
});
