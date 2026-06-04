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
};
