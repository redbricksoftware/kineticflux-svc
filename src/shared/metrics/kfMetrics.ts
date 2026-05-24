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
};
