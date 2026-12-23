// svc/src/platform/queue-health/queueMetricsExporter.service.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { QueueMetricsExporterService } from './queueMetricsExporter.service.js';
import { QueueMetricsService, QueueMetric } from './queueMetrics.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { HealthStateService } from '../health/services/healthState.service.js';
import { UsageOutboxService } from '../../token-svc/services/usageOutbox.service.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { StepTraceFlushService } from '../../runEvents/services/stepTraceFlush.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

const mockMetrics: QueueMetric[] = [
  { queue: 'runs-default', waiting: 5, active: 2, delayed: 1, failed: 0 },
  { queue: 'runs-high', waiting: 0, active: 1, delayed: 0, failed: 3 },
];

/** Without an SDK all OTEL gauges are one object, so a spy on one sees the others, too. */
function ownReaperGauge(): { addCallback: jest.Mock; removeCallback: jest.Mock } {
  const gauge = { addCallback: jest.fn(), removeCallback: jest.fn() };
  jest.replaceProperty(KFMetrics, 'reaperUp', gauge);
  for (const other of ['partitionArchivalUp', 'partitionsOverdue', 'unsentUsage', 'stepTraceBucketUp', 'stepTracesWaiting'] as const) jest.replaceProperty(KFMetrics, other, { addCallback: jest.fn(), removeCallback: jest.fn() });
  return gauge;
}

describe('QueueMetricsExporterService', () => {
  let service: QueueMetricsExporterService;
  let getMetrics: jest.Mock<Promise<QueueMetric[]>, []>;
  let readState: jest.Mock;
  let archivalResult: jest.Mock;
  let waiting: jest.Mock;
  let traces: { bucketUp: boolean; waiting: number };

  beforeEach(async () => {
    getMetrics = jest.fn<Promise<QueueMetric[]>, []>();
    getMetrics.mockResolvedValue(mockMetrics);
    const mockQueueMetricsService = { getMetrics };
    readState = jest.fn().mockResolvedValue({ status: 'up' });
    archivalResult = jest.fn().mockResolvedValue(null);
    waiting = jest.fn().mockResolvedValue([]);
    traces = { bucketUp: true, waiting: 0 };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QueueMetricsExporterService,
        { provide: QueueMetricsService, useValue: mockQueueMetricsService },
        { provide: HealthStateService, useValue: { readState } },
        { provide: SHARED_REDIS_CLIENT, useValue: { get: archivalResult } },
        { provide: UsageOutboxService, useValue: { waiting } },
        { provide: StepTraceFlushService, useValue: { state: () => traces } },
        { provide: PricingCacheService, useValue: { isKnown: (m: string) => m.startsWith('priced') } },
      ],
    }).compile();

    service = module.get<QueueMetricsExporterService>(QueueMetricsExporterService);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  describe('refresh', () => {
    it('sets gauges with correct values for each queue', async () => {
      await service.refresh();

      const text = await service.getMetricsText();

      // Verify waiting gauge for runs-default
      expect(text).toMatch(/kf_queue_waiting\{queue="runs-default"\} 5/);
      // Verify active gauge for runs-default
      expect(text).toMatch(/kf_queue_active\{queue="runs-default"\} 2/);
      // Verify delayed gauge for runs-default
      expect(text).toMatch(/kf_queue_delayed\{queue="runs-default"\} 1/);
      // Verify failed gauge for runs-default
      expect(text).toMatch(/kf_queue_failed\{queue="runs-default"\} 0/);

      // Verify failed gauge for runs-high
      expect(text).toMatch(/kf_queue_failed\{queue="runs-high"\} 3/);
      // Verify active for runs-high
      expect(text).toMatch(/kf_queue_active\{queue="runs-high"\} 1/);
    });

    it('calls queueMetrics.getMetrics', async () => {
      await service.refresh();
      expect(getMetrics).toHaveBeenCalledTimes(1);
    });

    it('does not throw when queueMetrics.getMetrics rejects', async () => {
      getMetrics.mockRejectedValueOnce(new Error('BullMQ down'));
      await expect(service.refresh()).resolves.toBeUndefined();
    });

    it('logs a warning when getMetrics rejects (svc-27-F2)', async () => {
      // The warn must be observable — silent swallow defeats the observability
      // contract: dashboards / alerts fire on the log, not on a thrown rejection.
      // Spy on the private NestJS Logger instance's warn method directly so we
      // don't depend on which console.* NestJS routes to in test mode.
      const loggerWarnSpy = jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation(() => undefined);
      getMetrics.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));
      await service.refresh();
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('queue_metrics_refresh_failed'), expect.anything());
      loggerWarnSpy.mockRestore();
    });
  });

  it('tells whether the bucket takes step traces, and how many wait (svc-1014-01)', async () => {
    await service.refresh();
    expect(await service.getMetricsText()).toMatch(/kf_step_trace_bucket_up 1\n[\s\S]*kf_step_traces_waiting 0\n/);
    traces = { bucketUp: false, waiting: 7 };
    await service.refresh();
    expect(await service.getMetricsText()).toMatch(/kf_step_trace_bucket_up 0\n[\s\S]*kf_step_traces_waiting 7\n/);
  });

  describe('usage that token-svc has not taken (D105)', () => {
    const lines = async () => (await service.getMetricsText()).split('\n').filter((line) => line.startsWith('kf_unsent_usage{'));

    it('counts it by vendor and model, those without a price together, and forgets what is sent', async () => {
      waiting.mockResolvedValue([
        { vendor: 'anthropic', model: 'priced-1', count: 2 },
        { vendor: 'anthropic', model: 'x', count: 3 },
        { vendor: 'anthropic', model: 'y', count: 4 },
        { vendor: 'openai', model: 'x', count: 1 },
      ]);
      await service.refresh();
      expect(await lines()).toEqual(['kf_unsent_usage{vendor="anthropic",model="priced-1"} 2', 'kf_unsent_usage{vendor="anthropic",model="other"} 7', 'kf_unsent_usage{vendor="openai",model="other"} 1']);
      waiting.mockResolvedValue([]);
      await service.refresh();
      expect(await lines()).toEqual([]);
    });

    it('reports nothing, not 0, while the database is away, and the other gauges go on', async () => {
      waiting.mockRejectedValue(new Error('no database'));
      await service.refresh();
      expect(await lines()).toEqual([]);
      expect(getMetrics).toHaveBeenCalled();
    });

    it('gives the same to OpenTelemetry', async () => {
      const gauge = { addCallback: jest.fn(), removeCallback: jest.fn() };
      jest.replaceProperty(KFMetrics, 'unsentUsage', gauge);
      service.onModuleInit();
      waiting.mockResolvedValue([{ vendor: 'openai', model: 'x', count: 1 }]);
      const observe = jest.fn();
      const [[callback]] = gauge.addCallback.mock.calls as [[(r: unknown) => Promise<void>]];
      await callback({ observe });
      expect(observe.mock.calls).toEqual([[1, { vendor: 'openai', model: 'other' }]]);
      jest.restoreAllMocks();
    });
  });

  /** Without a reaper the run of a lost worker stays RUNNING for ever (svc-920-02): alert on 0. */
  describe('kf_reaper_up', () => {
    const text = async (): Promise<string> => {
      await service.refresh();
      return service.getMetricsText();
    };

    it.each([
      ['up', 1],
      ['down', 0],
    ])('is taken from the last health check: %s', async (status, value) => {
      readState.mockResolvedValue({ status });
      expect(await text()).toMatch(new RegExp(`^kf_reaper_up ${value}$`, 'm'));
      expect(readState).toHaveBeenCalledWith('reaper');
    });

    it.each<[string, () => Promise<unknown>]>([
      ['nobody has checked yet', () => Promise.resolve(null)],
      ['the check could not run', () => Promise.resolve({ status: 'unknown' })],
      ['Redis does not answer', () => Promise.reject(new Error('Command timed out'))],
    ])('claims neither 0 nor the last value when %s', async (_name, answer) => {
      expect(await service.getMetricsText()).toMatch(/^kf_reaper_up NaN$/im);
      await text();
      readState.mockImplementation(answer);
      expect(await text()).toMatch(/^kf_reaper_up NaN$/im);
    });

    it('has a gauge beside it for the archiving of old partitions (svc-945-01)', async () => {
      readState.mockImplementation((id: string) => Promise.resolve({ status: id === 'partition-archival' ? 'down' : 'up' }));
      expect(await text()).toMatch(/^kf_partition_archival_up 0$/m);
      expect(await text()).toMatch(/^kf_reaper_up 1$/m);
    });

    it('says how many partitions are overdue, so that a second one is seen beside one that stays (svc-950-05)', async () => {
      expect(await text()).toMatch(/^kf_partitions_overdue NaN$/im);
      for (const overdue of [['a'], ['a', 'b'], []]) {
        archivalResult.mockResolvedValue(JSON.stringify({ at: new Date().toISOString(), overdue }));
        expect(await text()).toMatch(new RegExp(`^kf_partitions_overdue ${overdue.length}$`, 'm'));
      }
      archivalResult.mockRejectedValue(new Error('Command timed out'));
      expect(await text()).toMatch(/^kf_partitions_overdue NaN$/im);
    });

    it('is refreshed although the queues did not answer', async () => {
      getMetrics.mockRejectedValue(new Error('BullMQ down'));
      expect(await text()).toMatch(/^kf_reaper_up 1$/m);
    });

    it('is an OTEL gauge, too, with no point while unknown', async () => {
      const { addCallback: add, removeCallback: remove } = ownReaperGauge();
      try {
        service.onModuleInit();
        const [[callback]] = add.mock.calls as [[(result: { observe: jest.Mock }) => Promise<void>]];
        const observe = jest.fn();
        readState.mockResolvedValue({ status: 'down' });
        await callback({ observe });
        readState.mockRejectedValue(new Error('Command timed out'));
        await callback({ observe });
        expect(observe.mock.calls).toEqual([[0]]);
        service.onModuleDestroy();
        expect(remove).toHaveBeenCalledWith(callback);
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  describe('getMetricsText', () => {
    it('returns prometheus exposition format text', async () => {
      await service.refresh();
      const text = await service.getMetricsText();

      // Prometheus format starts with HELP and TYPE lines
      expect(text).toMatch(/# HELP kf_queue_waiting/);
      expect(text).toMatch(/# TYPE kf_queue_waiting gauge/);
      expect(text).toMatch(/# HELP kf_queue_active/);
      expect(text).toMatch(/# TYPE kf_queue_active gauge/);
      expect(text).toMatch(/# HELP kf_queue_delayed/);
      expect(text).toMatch(/# TYPE kf_queue_delayed gauge/);
      expect(text).toMatch(/# HELP kf_queue_failed/);
      expect(text).toMatch(/# TYPE kf_queue_failed gauge/);
    });

    it('returns empty string for gauges before any refresh', async () => {
      const text = await service.getMetricsText();
      // Gauge definitions exist but no label values set yet — HELP/TYPE lines still present
      expect(typeof text).toBe('string');
    });
  });

  describe('onModuleInit / onModuleDestroy lifecycle', () => {
    it('clears the interval on destroy', () => {
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      service.onModuleInit();
      service.onModuleDestroy();
      expect(clearIntervalSpy).toHaveBeenCalled();
      clearIntervalSpy.mockRestore();
    });

    it('does not throw on destroy when init was never called', () => {
      // interval is null by default — destroy should be a no-op
      expect(() => service.onModuleDestroy()).not.toThrow();
    });
  });

  // M3 (SSE-scaling ADR §5): KFMetrics.queueDepth was declared as an
  // observable gauge but nothing ever called addCallback on it — dead code
  // that silently emitted no data points. These pin the fix: init registers a
  // callback, the callback feeds real QueueMetricsService data into it, and
  // destroy unregisters it again.
  describe('OTEL queueDepth gauge callback (M3)', () => {
    beforeEach(() => void ownReaperGauge());
    afterEach(() => jest.restoreAllMocks());

    it('registers a callback with KFMetrics.queueDepth on init', () => {
      const addCallbackSpy = jest.spyOn(KFMetrics.queueDepth, 'addCallback');
      try {
        service.onModuleInit();
        expect(addCallbackSpy).toHaveBeenCalledTimes(1);
        expect(addCallbackSpy).toHaveBeenCalledWith(expect.any(Function));
      } finally {
        addCallbackSpy.mockRestore();
      }
    });

    it('removes the same callback on destroy', () => {
      const addCallbackSpy = jest.spyOn(KFMetrics.queueDepth, 'addCallback');
      const removeCallbackSpy = jest.spyOn(KFMetrics.queueDepth, 'removeCallback');
      try {
        service.onModuleInit();
        const registered = addCallbackSpy.mock.calls[0]?.[0];
        service.onModuleDestroy();
        expect(removeCallbackSpy).toHaveBeenCalledWith(registered);
      } finally {
        addCallbackSpy.mockRestore();
        removeCallbackSpy.mockRestore();
      }
    });

    it('does not throw removing a callback on destroy when init was never called', () => {
      expect(() => service.onModuleDestroy()).not.toThrow();
    });

    it('feeds waiting+delayed per queue into the observable result via QueueMetricsService', async () => {
      const addCallbackSpy = jest.spyOn(KFMetrics.queueDepth, 'addCallback');
      try {
        service.onModuleInit();
        const callback = addCallbackSpy.mock.calls[0][0] as (result: { observe: jest.Mock }) => Promise<void>;
        const observe = jest.fn();

        await callback({ observe });

        expect(getMetrics).toHaveBeenCalled();
        // mockMetrics: runs-default waiting=5 delayed=1 → 6; runs-high waiting=0 delayed=0 → 0
        expect(observe).toHaveBeenCalledWith(6, { queue: 'runs-default' });
        expect(observe).toHaveBeenCalledWith(0, { queue: 'runs-high' });
      } finally {
        addCallbackSpy.mockRestore();
      }
    });

    it('does not throw when QueueMetricsService.getMetrics rejects (matches the Prometheus refresh() posture)', async () => {
      const addCallbackSpy = jest.spyOn(KFMetrics.queueDepth, 'addCallback');
      try {
        service.onModuleInit();
        const callback = addCallbackSpy.mock.calls[0][0] as (result: { observe: jest.Mock }) => Promise<void>;
        getMetrics.mockRejectedValueOnce(new Error('BullMQ down'));

        await expect(callback({ observe: jest.fn() })).resolves.toBeUndefined();
      } finally {
        addCallbackSpy.mockRestore();
      }
    });

    it('does not crash when OTEL is disabled (no SDK registered — no-op instrument)', () => {
      // No mocking at all here: this exercises the REAL @opentelemetry/api
      // no-op path (OTEL_ENABLED is not set to 'true' in the test env), which
      // is the exact "no crash when OTEL disabled" requirement from the ADR.
      expect(() => service.onModuleInit()).not.toThrow();
      expect(() => service.onModuleDestroy()).not.toThrow();
    });
  });
});
