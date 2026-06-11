// svc/src/platform/queue-health/queueMetricsExporter.service.ts
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Gauge, Registry } from 'prom-client';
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
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
  }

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
