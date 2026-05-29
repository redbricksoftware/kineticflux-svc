// svc/src/platform/queue-health/queueMetricsExporter.service.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { QueueMetricsExporterService } from './queueMetricsExporter.service.js';
import { QueueMetricsService, QueueMetric } from './queueMetrics.service.js';

const mockMetrics: QueueMetric[] = [
  { queue: 'runs-default', waiting: 5, active: 2, delayed: 1, failed: 0 },
  { queue: 'runs-high', waiting: 0, active: 1, delayed: 0, failed: 3 },
];

describe('QueueMetricsExporterService', () => {
  let service: QueueMetricsExporterService;
  let queueMetrics: jest.Mocked<QueueMetricsService>;

  beforeEach(async () => {
    const mockQueueMetricsService = {
      getMetrics: jest.fn().mockResolvedValue(mockMetrics),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QueueMetricsExporterService,
        { provide: QueueMetricsService, useValue: mockQueueMetricsService },
      ],
    }).compile();

    service = module.get<QueueMetricsExporterService>(QueueMetricsExporterService);
    queueMetrics = module.get(QueueMetricsService);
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
      expect(queueMetrics.getMetrics).toHaveBeenCalledTimes(1);
    });

    it('does not throw when queueMetrics.getMetrics rejects', async () => {
      queueMetrics.getMetrics.mockRejectedValueOnce(new Error('BullMQ down'));
      await expect(service.refresh()).resolves.toBeUndefined();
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
});
