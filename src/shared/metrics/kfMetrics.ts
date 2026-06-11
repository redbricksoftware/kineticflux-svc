import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('kf-svc');

export const KFMetrics = {
  runEnqueued: meter.createCounter('kf.run.enqueued_total', {
    description: 'Total runs enqueued',
  }),
  runTerminal: meter.createCounter('kf.run.terminal_total', {
    description: 'Total runs reaching terminal status',
  }),
  queueDepth: meter.createObservableGauge('kf.queue.depth', {
    description: 'Current queue depth (waiting + delayed)',
  }),
  webhookDelivery: meter.createCounter('kf.webhook_delivery.total', {
    description: 'Outbound webhook delivery attempts',
  }),
  sseConnections: meter.createUpDownCounter('kf.sse.active_connections', {
    description: 'Active SSE connections',
  }),
  // Incremented every time the webhook-ingress rate-limit guard's Redis path
  // throws and it falls back to the in-process per-replica counter. A sustained
  // non-zero rate means Redis is unavailable to the ingress guards and the
  // cluster-global cap has degraded to a per-replica one — alert on it.
  webhookRlFailOpen: meter.createCounter('kf.webhook_rate_limit.redis_failopen_total', {
    description: 'Webhook rate-limit guard Redis failures that fell back to the in-process counter',
  }),
  // Per-source-IP webhook ingress cap (svc-flows-runs-4). The IP layer is the
  // abuse-prevention layer (vs the per-trigger functional layer): it fails CLOSED
  // (429) on a Redis error rather than degrading. Both counters are alertable.
  webhookIpRlExceeded: meter.createCounter('kf.webhook_rate_limit.ip_exceeded_total', {
    description: 'Webhook ingress requests rejected (429) for exceeding the per-source-IP cap',
  }),
  webhookIpRlRedisError: meter.createCounter('kf.webhook_rate_limit.ip_redis_error_total', {
    description: 'Webhook per-IP rate-limit Redis errors (fail-closed → 429); a sustained rate means Redis is down for the ingress guard',
  }),
  // Per-source-IP cap on the run-status polling endpoint (svc-35-F4). Same
  // fail-CLOSED semantics as the inbound webhook IP layer: an unauthenticated
  // caller doing a DB/Vault work-amplification attack is stopped here before
  // WebhookPollApiKeyGuard runs.
  webhookPollIpRlExceeded: meter.createCounter('kf.webhook_poll_rate_limit.ip_exceeded_total', {
    description: 'Webhook-poll requests rejected (429) for exceeding the per-source-IP cap before auth',
  }),
  webhookPollIpRlRedisError: meter.createCounter('kf.webhook_poll_rate_limit.ip_redis_error_total', {
    description: 'Webhook-poll per-IP rate-limit Redis errors (fail-closed → 429)',
  }),
};
