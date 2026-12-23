import { register } from 'node:module';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { OTLP_TIMEOUT_MS, createOtelShutdownHandler } from './otel-shutdown.js';

export function initTracing(serviceName: string): void {
  if (process.env.OTEL_ENABLED !== 'true') return;

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4317';

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SEMRESATTRS_SERVICE_NAME]: serviceName,
    }),
    traceExporter: new OTLPTraceExporter({ url: endpoint, timeoutMillis: OTLP_TIMEOUT_MS }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: endpoint, timeoutMillis: OTLP_TIMEOUT_MS }),
        exportIntervalMillis: 60_000,
      }),
    ],
    instrumentations: [getNodeAutoInstrumentations()],
  });

  // svc-35-F5: guard start() against init failures.
  try {
    // NestJS 12 is ESM only. Without this hook OTEL cannot patch it, nor express, which
    // it imports: spans lose their route, and nothing says so. Only for these two: the
    // hook rewrites a module, and loses a name that a package exports by two paths, as
    // shared-dto does. svc would then not start.
    register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, { data: { include: [/\/node_modules\/(@nestjs\/core|express)\//] } });
    sdk.start();
  } catch (err) {
    // eslint-disable-next-line no-console -- initTracing() runs before Nest's DI container exists (called pre-bootstrap in main.ts), so there is no Logger to use.
    console.warn('[tracing] OTEL SDK start() failed — telemetry disabled', err);
    return;
  }

  // Flush buffered spans/metrics before the process exits. Deduped across BOTH
  // signals (a `--watch` restart can re-deliver SIGTERM — the cause of the
  // duplicate "shutdown failed" logs). We do NOT call process.exit — Nest's
  // shutdown hooks own termination; this only flushes.
  const handler = createOtelShutdownHandler(() => sdk.shutdown());
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}
