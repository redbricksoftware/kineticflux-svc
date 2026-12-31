// svc/src/platform/queue-health/queueMetricsExporter.service.ts
import { Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { ObservableResult } from '@opentelemetry/api';
import { Gauge, Registry } from '@prometheus-io/client';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import type { Redis } from 'ioredis';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { StepTraceFlushService } from '../../runEvents/services/stepTraceFlush.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { UsageOutboxService } from '../../token-svc/services/usageOutbox.service.js';
import { readArchivalResult } from '../services/partitionArchival.service.js';
import { HealthStateService } from '../health/services/healthState.service.js';
import { QueueMetricsService } from './queueMetrics.service.js';

@Injectable()
export class QueueMetricsExporterService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueMetricsExporterService.name);
  readonly registry = new Registry();
  private interval: NodeJS.Timeout | null = null;

  private readonly waitingGauge: Gauge<'queue'>;
  private readonly activeGauge: Gauge<'queue'>;
  private readonly delayedGauge: Gauge<'queue'>;
  private readonly failedGauge: Gauge<'queue'>;

  /** 1 or 0 as the health poller last saw it; NaN while nobody knows, so that no alert reads an outage of Redis as a dead reaper. */
  private readonly reaperGauge: Gauge;
  /** The same for the archiving of old partitions. (svc-945-01) */
  private readonly archivalGauge: Gauge;
  private readonly overdueGauge: Gauge;
  /** (D105) */
  private readonly unsentGauge: Gauge<'vendor' | 'model'>;
  /** (svc-1014-01) */
  private readonly traceBucketGauge: Gauge;
  private readonly tracesWaitingGauge: Gauge;

  constructor(
    private readonly queueMetrics: QueueMetricsService,
    private readonly healthState: HealthStateService,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
    private readonly usageOutbox: UsageOutboxService,
    private readonly pricing: PricingCacheService,
    private readonly stepTraces: StepTraceFlushService,
  ) {
    this.traceBucketGauge = new Gauge({
      name: 'kf_step_trace_bucket_up',
      help: 'Whether the bucket of the platform takes the step traces of this pod. Alert when it stays 0 for 10 minutes: they wait in the stream of the run events, and the oldest are lost when that is full',
      registers: [this.registry],
    });
    this.tracesWaitingGauge = new Gauge({
      name: 'kf_step_traces_waiting',
      help: 'Step traces that this pod has yet to store',
      registers: [this.registry],
    });
    this.reaperGauge = new Gauge({
      name: 'kf_reaper_up',
      help: 'Whether a run reaper is alive. Without one the runs of lost workers stay RUNNING',
      registers: [this.registry],
    });
    this.reaperGauge.set(NaN);
    this.archivalGauge = new Gauge({
      name: 'kf_partition_archival_up',
      help: 'Whether the archiving of old partitions runs. What it had to leave is in kf_partitions_overdue',
      registers: [this.registry],
    });
    this.archivalGauge.set(NaN);
    this.overdueGauge = new Gauge({
      name: 'kf_partitions_overdue',
      help: 'Old partitions that the archiving should have removed weeks ago. Alert when it rises: a locked bucket of one customer can keep it above 0',
      registers: [this.registry],
    });
    this.overdueGauge.set(NaN);
    this.unsentGauge = new Gauge({
      name: 'kf_unsent_usage',
      help: 'Usage that token-svc has not taken yet; "other" is a model without a price, the log line usage_not_charged names it. Every pod reports the same number, so take the max. Alert when it stays above 0 for an hour',
      labelNames: ['vendor', 'model'],
      registers: [this.registry],
    });
    this.waitingGauge = new Gauge({
      name: 'kf_queue_waiting',
      help: 'Runs of the tier that could start now, and jobs that wait in usage-retry',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.activeGauge = new Gauge({
      name: 'kf_queue_active',
      help: 'Runs that a worker has, and jobs in work',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.delayedGauge = new Gauge({
      name: 'kf_queue_delayed',
      help: 'Runs that wait for the time of their next attempt, and delayed jobs',
      labelNames: ['queue'],
      registers: [this.registry],
    });
    this.failedGauge = new Gauge({
      name: 'kf_queue_failed',
      help: 'Runs of the last 24 hours that failed or ran out of time, and failed jobs',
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
    KFMetrics.reaperUp.addCallback(this.observeReaper);
    KFMetrics.partitionArchivalUp.addCallback(this.observeArchival);
    KFMetrics.partitionsOverdue.addCallback(this.observeOverdue);
    KFMetrics.unsentUsage.addCallback(this.observeUnsentUsage);
    KFMetrics.stepTraceBucketUp.addCallback(this.observeTraceBucket);
    KFMetrics.stepTracesWaiting.addCallback(this.observeTracesWaiting);
  }

  onModuleDestroy(): void {
    if (this.interval) clearInterval(this.interval);
    KFMetrics.queueDepth.removeCallback(this.observeQueueDepth);
    KFMetrics.reaperUp.removeCallback(this.observeReaper);
    KFMetrics.partitionArchivalUp.removeCallback(this.observeArchival);
    KFMetrics.partitionsOverdue.removeCallback(this.observeOverdue);
    KFMetrics.unsentUsage.removeCallback(this.observeUnsentUsage);
    KFMetrics.stepTraceBucketUp.removeCallback(this.observeTraceBucket);
    KFMetrics.stepTracesWaiting.removeCallback(this.observeTracesWaiting);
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

  private readonly observeReaper = async (result: ObservableResult): Promise<void> => {
    const up = await this.upOf('reaper');
    if (!Number.isNaN(up)) result.observe(up);
  };

  private readonly observeArchival = async (result: ObservableResult): Promise<void> => {
    const up = await this.upOf('partition-archival');
    if (!Number.isNaN(up)) result.observe(up);
  };

  private readonly observeOverdue = async (result: ObservableResult): Promise<void> => {
    const count = await this.overdue();
    if (!Number.isNaN(count)) result.observe(count);
  };

  private readonly observeUnsentUsage = async (result: ObservableResult): Promise<void> => {
    for (const { count, ...labels } of (await this.unsentUsage()) ?? []) result.observe(count, labels);
  };

  private readonly observeTraceBucket = (result: ObservableResult): void => result.observe(Number(this.stepTraces.state().bucketUp));
  private readonly observeTracesWaiting = (result: ObservableResult): void => result.observe(this.stepTraces.state().waiting);

  /** Null while nobody knows. Only models with a price have a label of their own: the names of others come from the settings of customers. */
  private async unsentUsage(): Promise<Array<{ vendor: string; model: string; count: number }> | null> {
    try {
      const sums = new Map<string, { vendor: string; model: string; count: number }>();
      for (const { vendor, model: name, count } of await this.usageOutbox.waiting()) {
        const model = this.pricing.isKnown(name) ? name : 'other';
        const key = `${vendor} ${model}`;
        sums.set(key, { vendor, model, count: count + (sums.get(key)?.count ?? 0) });
      }
      return [...sums.values()];
    } catch (err) {
      this.logger.warn('unsent_usage_gauge_refresh_failed', { err: (err as Error).message });
      return null;
    }
  }

  /** By the last run of the archiving; NaN while nobody knows. */
  private async overdue(): Promise<number> {
    return (await readArchivalResult(this.redis))?.overdue.length ?? NaN;
  }

  /** The state the leader has recorded, not a scan of its own: every pod runs this. */
  private async upOf(entityId: 'reaper' | 'partition-archival'): Promise<number> {
    const state = await this.healthState.readState(entityId).catch((err: unknown) => {
      this.logger.warn('health_gauge_refresh_failed', { entityId, err: (err as Error).message });
      return null;
    });
    if (state?.status === 'up') return 1;
    return state?.status === 'down' ? 0 : NaN;
  }

  async refresh(): Promise<void> {
    const { bucketUp, waiting } = this.stepTraces.state();
    this.traceBucketGauge.set(Number(bucketUp));
    this.tracesWaitingGauge.set(waiting);
    this.reaperGauge.set(await this.upOf('reaper'));
    this.archivalGauge.set(await this.upOf('partition-archival'));
    this.overdueGauge.set(await this.overdue());
    const unsent = await this.unsentUsage();
    this.unsentGauge.reset();
    for (const { count, ...labels } of unsent ?? []) this.unsentGauge.set(labels, count);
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
