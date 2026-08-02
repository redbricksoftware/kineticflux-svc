// svc/src/platform/queue-health/queueMetricsExporter.service.ts
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { ObservableResult } from '@opentelemetry/api';
import { Gauge, Registry } from 'prom-client';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { QueueMetricsService } from './queueMetrics.service.js';

@Injectable()
export class QueueMetricsExporterService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueMetricsExporterService.name);
  readonly registry = new Registry();
  private interval: NodeJS.Timeout | null = null;

  private readonly waitingGauge: Gauge;
  private readonly activeGauge: Gauge;
  private readonly delayedGauge: Gauge;
  private readonly failedGauge: Gauge;

  constructor(private readonly queueMetrics: QueueMetricsService) {
    this.waitingGauge = new Gauge({
      name: 'kf_queue_waiting',
      help: 'Jobs waiting in queue',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.activeGauge = new Gauge({
      name: 'kf_queue_active',
      help: 'Jobs actively processing',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.delayedGauge = new Gauge({
      name: 'kf_queue_delayed',
      help: 'Jobs in delayed state',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.failedGauge = new Gauge({
      name: 'kf_queue_failed',
      help: 'Jobs in failed state',
      labelNames: ['queue'],
      registers: [this.registry],
    });
  }

  onModuleInit(): void {
    this.interval = setInterval(() => void this.refresh(), 15_000);
    void this.refresh();
    // M3 (SSE-scaling ADR §5): KFMetrics.queueDepth was declared as an
    // observable gauge but no addCallback was ever registered for it — it
    // silently emitted nothing. Feed it from the same QueueMetricsService the
    // Prometheus gauges above already use. Safe when OTEL_ENABLED=false: with
    // no SDK started, @opentelemetry/api hands back a no-op instrument whose
    // addCallback just stores the callback and nothing ever collects it, so
    // this registration is inert rather than a crash risk.
    KFMetrics.queueDepth.addCallback(this.observeQueueDepth);
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
    KFMetrics.queueDepth.removeCallback(this.observeQueueDepth);
  }

  /**
   * OTEL pull-based callback for `kf.queue.depth` — invoked by a
   * PeriodicExportingMetricReader at collection time (only when OTEL_ENABLED
   * is on and an SDK is registered). Reports one data point per queue,
   * `waiting + delayed` (matches the gauge's declared description), tagged
   * with a `queue` attribute so it can be summed or broken out downstream.
   */
  private readonly observeQueueDepth = async (result: ObservableResult): Promise<void> => {
    try {
      const metrics = await this.queueMetrics.getMetrics();
      for (const m of metrics) {
        result.observe(m.waiting + m.delayed, { queue: m.queue });
      }
    } catch (err) {
      this.logger.warn('queue_depth_gauge_callback_failed', { err: (err as Error).message });
    }
  };

  async refresh(): Promise<void> {
    try {
      const metrics = await this.queueMetrics.getMetrics();
      for (const m of metrics) {
        this.waitingGauge.set({ queue: m.queue }, m.waiting);
        this.activeGauge.set({ queue: m.queue }, m.active);
        this.delayedGauge.set({ queue: m.queue }, m.delayed);
        this.failedGauge.set({ queue: m.queue }, m.failed);
      }
    } catch (err) {
      // Log so the failure is observable in dashboards / alerts (svc-27-F2).
      // Gauges retain their last-set values — a kf_queue_scrape_healthy gauge
      // or timestamp-based staleness check can detect the frozen-value case.
      this.logger.warn('queue_metrics_refresh_failed — gauges may be stale', { err: (err as Error).message });
    }
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
