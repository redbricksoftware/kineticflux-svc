import { EventEmitter2 } from '@nestjs/event-emitter';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { Test } from '@nestjs/testing';
import { WebhookOutboundDispatcherService } from './webhookOutboundDispatcher.service.js';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { getQueueToken } from '@nestjs/bullmq';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN } from './webhookOutboundRateLimit.js';

describe('WebhookOutboundDispatcherService', () => {
  let service: WebhookOutboundDispatcherService;
  const mockFlowRepo = { findOne: jest.fn() };
  const mockFlowRunRepo = { findOne: jest.fn() };
  const mockDeliveryRepo = { save: jest.fn(), create: jest.fn((v: unknown) => v) };
  const mockQueue = { add: jest.fn() as jest.Mock<unknown, [string, { body?: Record<string, unknown> } & Record<string, unknown>, Record<string, unknown>?]> };
  // The real one refuses a name that it does not like. (svc-083-03, svc-103-02)
  const mockEvents = new KFEventEmitterV2(new EventEmitter2());
  jest.spyOn(mockEvents, 'emit');
  const mockRedis = { eval: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    // Default: well under the cap.
    mockRedis.eval.mockResolvedValue(1);
    const module = await Test.createTestingModule({
      providers: [
        WebhookOutboundDispatcherService,
        { provide: getRepositoryToken(Flow, 'read'), useValue: mockFlowRepo },
        // SVC-BUG-059: the FlowRun row is fetched from the WRITER (no 'read'
        // qualifier). Registering it under the replica token instead would fail
        // DI here — which is the point: the token IS the assertion that this
        // service no longer reads the terminal row off a lagging replica.
        { provide: getRepositoryToken(FlowRun), useValue: mockFlowRunRepo },
        { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo },
        { provide: getQueueToken('webhooks-delivery'), useValue: mockQueue },
        { provide: KFEventEmitterV2, useValue: mockEvents },
        { provide: SHARED_REDIS_CLIENT, useValue: mockRedis },
      ],
    }).compile();
    service = module.get(WebhookOutboundDispatcherService);
  });

  describe('SVC-SEC-081 — per-org outbound rate cap', () => {
    beforeEach(() => {
      mockFlowRepo.findOne.mockResolvedValue({ webhookUrl: 'https://example.com/hook', webhookSecretRefId: null });
      mockFlowRunRepo.findOne.mockResolvedValue({ status: 'FAILED', startedAt: null, finishedAt: null, attempt: 1, totalCostMicros: '0', triggeredBy: 'API' });
    });

    it('debits one token from the org outbound bucket before enqueueing', async () => {
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });
      expect(mockRedis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:webhook:org:org1:rl', '60', '1');
      expect(mockQueue.add).toHaveBeenCalled();
    });

    it('skips the delivery and does not enqueue when the org bucket exceeds the cap', async () => {
      mockRedis.eval.mockResolvedValueOnce(WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN + 1);
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('emits webhook.outbound.rate_limited (not .dispatched) when a delivery is skipped for rate limiting', async () => {
      mockRedis.eval.mockResolvedValueOnce(WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN + 1);
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });
      expect(mockEvents.emit).toHaveBeenCalledWith('webhook.outbound.rate_limited', expect.objectContaining({ flowId: 'f1', flowRunId: 'r1', organizationId: 'org1' }));
      expect(mockEvents.emit).not.toHaveBeenCalledWith('webhook.outbound.dispatched', expect.anything());
    });

    it('fails OPEN (still delivers) on a Redis error — unlike the run-enqueue guard, there is no caller to retry a dropped webhook delivery', async () => {
      mockRedis.eval.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });
      expect(mockQueue.add).toHaveBeenCalled();
    });

    it('keys the bucket per-org, not globally', async () => {
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org-a', flowRunId: 'r1' });
      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org-b', flowRunId: 'r2' });
      const keys = mockRedis.eval.mock.calls.map((c: unknown[]) => c[2]);
      expect(keys).toEqual(['kf:webhook:org:org-a:rl', 'kf:webhook:org:org-b:rl']);
    });
  });

  it('does nothing when flow has no webhookUrl', async () => {
    mockFlowRepo.findOne.mockResolvedValue({ webhookUrl: null });
    await service.dispatchIfConfigured('run.failed', {
      flowId: 'f1',
      organizationId: 'org1',
      flowRunId: 'r1',
    });
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it('does nothing when flow is not found', async () => {
    mockFlowRepo.findOne.mockResolvedValue(null);
    await service.dispatchIfConfigured('run.failed', {
      flowId: 'f1',
      organizationId: 'org1',
      flowRunId: 'r1',
    });
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it('enqueues delivery job when flow has webhookUrl', async () => {
    mockFlowRepo.findOne.mockResolvedValue({ webhookUrl: 'https://example.com/hook', webhookSecretRefId: null });
    mockFlowRunRepo.findOne.mockResolvedValue({
      status: 'FAILED',
      startedAt: new Date('2026-01-01T00:00:00Z'),
      finishedAt: new Date('2026-01-01T00:00:05Z'),
      attempt: 1,
      totalCostMicros: '500',
      triggeredBy: 'WEBHOOK',
    });

    await service.dispatchIfConfigured('run.failed', {
      flowId: 'f1',
      organizationId: 'org1',
      flowRunId: 'r1',
      errorType: 'TIMEOUT',
      errorMessage: 'Timed out',
    });

    const [jobName, jobData, jobOpts] = mockQueue.add.mock.calls[0];
    expect(jobName).toBe('deliver');
    expect(jobData).toMatchObject({
      flowRunId: 'r1',
      flowId: 'f1',
      organizationId: 'org1',
      webhookUrl: 'https://example.com/hook',
      webhookSecretRefId: null,
    });
    expect(jobData.body).toMatchObject({
      event: 'run.terminal',
      status: 'FAILED',
      attempt: 1,
      durationMs: 5000,
      totalCostMicros: '500',
      triggeredBy: 'WEBHOOK',
      error: { code: 'TIMEOUT', message: 'Timed out' },
    });
    // RES-SVC-11: the base delay is jittered per job so N run completions that
    // fail together don't re-attempt in lockstep against a recovering receiver
    // (BullMQ's 'exponential' has no jitter of its own). Assert the shape and
    // the band, not an exact value.
    const backoff = (jobOpts as { attempts: number; backoff: { type: string; delay: number } }).backoff;
    expect(jobOpts).toMatchObject({ attempts: 5 });
    expect(backoff.type).toBe('exponential');
    expect(backoff.delay).toBeGreaterThanOrEqual(1500);
    expect(backoff.delay).toBeLessThan(2500);

    // SECURITY (audit W10): the dispatched event must emit a sanitized URL
    // (origin+pathname only) — never the raw webhookUrl which may contain
    // userinfo or query-string credentials.
    const deliveryId = (jobData as { deliveryId: string }).deliveryId;
    expect(mockEvents.emit).toHaveBeenCalledWith(
      'webhook.outbound.dispatched',
      expect.objectContaining({
        deliveryId,
        flowId: 'f1',
        flowRunId: 'r1',
        organizationId: 'org1',
        webhookUrl: 'https://example.com/hook', // origin+pathname, no credentials
      }),
    );
  });

  it('strips credentials from webhookUrl in dispatched event', async () => {
    mockFlowRepo.findOne.mockResolvedValue({
      webhookUrl: 'https://user:pass@example.com/hook?token=secret',
      webhookSecretRefId: null,
    });
    mockFlowRunRepo.findOne.mockResolvedValue(null);

    await service.dispatchIfConfigured('run.completed', {
      flowId: 'f1',
      organizationId: 'org1',
      flowRunId: 'r1',
    });

    // The job payload still carries the full URL (needed for the actual fetch).
    const [, jobData] = mockQueue.add.mock.calls[0];
    expect((jobData as { webhookUrl: string }).webhookUrl).toBe('https://user:pass@example.com/hook?token=secret');

    // The event payload must NOT include userinfo or query params.
    expect(mockEvents.emit).toHaveBeenCalledWith(
      'webhook.outbound.dispatched',
      expect.objectContaining({
        webhookUrl: 'https://example.com/hook', // sanitized: no user:pass, no ?token=
      }),
    );
  });

  describe('SVC-BUG-059 — the event name is authoritative for status, the row is enrichment only', () => {
    beforeEach(() => {
      mockFlowRepo.findOne.mockResolvedValue({ webhookUrl: 'https://example.com/hook', webhookSecretRefId: null });
    });

    it('delivers SUCCEEDED for run.completed even when the fetched row still says RUNNING (stale-row regression)', async () => {
      // The exact SVC-BUG-059 shape: a row that has not yet been updated to its
      // terminal status (replica lag, or a row read mid-write) must NOT override
      // the status the event name already stated.
      mockFlowRunRepo.findOne.mockResolvedValue({ status: 'RUNNING', startedAt: new Date('2026-01-01T00:00:00Z'), finishedAt: null, attempt: 1, totalCostMicros: '0', triggeredBy: 'API' });

      await service.dispatchIfConfigured('run.completed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });

      const [, jobData] = mockQueue.add.mock.calls[0];
      expect(jobData.body).toMatchObject({ status: 'SUCCEEDED' });
    });

    it('delivers FAILED for run.failed even when the fetched row still says QUEUED', async () => {
      mockFlowRunRepo.findOne.mockResolvedValue({ status: 'QUEUED', startedAt: null, finishedAt: null, attempt: 2, totalCostMicros: '0', triggeredBy: 'API' });

      await service.dispatchIfConfigured('run.failed', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });

      const [, jobData] = mockQueue.add.mock.calls[0];
      expect(jobData.body).toMatchObject({ status: 'FAILED' });
    });

    it('still uses the row for the enrichment fields (attempt / cost / triggeredBy) it is the only source of', async () => {
      mockFlowRunRepo.findOne.mockResolvedValue({ status: 'RUNNING', startedAt: new Date('2026-01-01T00:00:00Z'), finishedAt: new Date('2026-01-01T00:00:07Z'), attempt: 3, totalCostMicros: '900', triggeredBy: 'SCHEDULE' });

      await service.dispatchIfConfigured('run.timed_out', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });

      const [, jobData] = mockQueue.add.mock.calls[0];
      expect(jobData.body).toMatchObject({ status: 'TIMED_OUT', attempt: 3, totalCostMicros: '900', triggeredBy: 'SCHEDULE', durationMs: 7000 });
    });

    it('falls back to the row status ONLY for an unrecognised event name', async () => {
      // Forward-compat: a future `run.something_new` this switch predates is the
      // one case where the row is the better guess.
      mockFlowRunRepo.findOne.mockResolvedValue({ status: 'SOME_NEW_TERMINAL', startedAt: null, finishedAt: null, attempt: 1, totalCostMicros: '0', triggeredBy: 'API' });

      await service.dispatchIfConfigured('run.something_new', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });

      const [, jobData] = mockQueue.add.mock.calls[0];
      expect(jobData.body).toMatchObject({ status: 'SOME_NEW_TERMINAL' });
    });

    it('reports UNKNOWN when neither the event name nor the row can supply a status', async () => {
      mockFlowRunRepo.findOne.mockResolvedValue(null);

      await service.dispatchIfConfigured('run.something_new', { flowId: 'f1', organizationId: 'org1', flowRunId: 'r1' });

      const [, jobData] = mockQueue.add.mock.calls[0];
      expect(jobData.body).toMatchObject({ status: 'UNKNOWN' });
    });
  });

  it('falls back to event name status when FlowRun not found', async () => {
    mockFlowRepo.findOne.mockResolvedValue({ webhookUrl: 'https://example.com/hook', webhookSecretRefId: 'secret-ref-1' });
    mockFlowRunRepo.findOne.mockResolvedValue(null);

    await service.dispatchIfConfigured('run.completed', {
      flowId: 'f1',
      organizationId: 'org1',
      flowRunId: 'r1',
    });

    const [jobName, jobData] = mockQueue.add.mock.calls[0];
    expect(jobName).toBe('deliver');
    expect(jobData).toMatchObject({ webhookSecretRefId: 'secret-ref-1' });
    expect(jobData.body).toMatchObject({
      status: 'SUCCEEDED',
      attempt: 1,
      durationMs: null,
      error: null,
    });
  });
});
