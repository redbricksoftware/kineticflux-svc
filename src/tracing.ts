import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

export function initTracing(serviceName: string): void {
  if (process.env.OTEL_ENABLED !== 'true') return;

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4317';

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SEMRESATTRS_SERVICE_NAME]: serviceName,
    }),
    traceExporter: new OTLPTraceExporter({ url: endpoint }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: endpoint }),
      exportIntervalMillis: 60_000,
    }),
    instrumentations: [getNodeAutoInstrumentations()],
  });

  // svc-35-F5: guard start() against init failures and register a SIGTERM
  // handler to force-flush buffered spans/metrics before pod drain.
  try {
    sdk.start();
  } catch (err) {
    console.warn('[tracing] OTEL SDK start() failed — telemetry disabled', err);
    return;
  }

  process.on('SIGTERM', () => {
    sdk.shutdown().catch((err) => {
      console.warn('[tracing] OTEL SDK shutdown failed', err);
    });
  });
}
