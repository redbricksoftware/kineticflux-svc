import { Test } from '@nestjs/testing';
import { WebhookOutboundDispatcherService } from './webhookOutboundDispatcher.service.js';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { getQueueToken } from '@nestjs/bullmq';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

describe('WebhookOutboundDispatcherService', () => {
  let service: WebhookOutboundDispatcherService;
  const mockFlowRepo = { findOne: jest.fn() };
  const mockFlowRunRepo = { findOne: jest.fn() };
  const mockDeliveryRepo = { save: jest.fn(), create: jest.fn((v: unknown) => v) };
  const mockQueue = { add: jest.fn() as jest.Mock<unknown, [string, { body?: Record<string, unknown> } & Record<string, unknown>, Record<string, unknown>?]> };
  const mockEvents = { sendMessage: jest.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockEvents.sendMessage.mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      providers: [
        WebhookOutboundDispatcherService,
        { provide: getRepositoryToken(Flow, 'read'), useValue: mockFlowRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: mockFlowRunRepo },
        { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo },
        { provide: getQueueToken('webhooks-delivery'), useValue: mockQueue },
        { provide: KFEventEmitterV2, useValue: mockEvents },
      ],
    }).compile();
    service = module.get(WebhookOutboundDispatcherService);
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
    expect(jobOpts).toMatchObject({
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
    });

    // SECURITY (audit W10): the dispatched event must emit a sanitized URL
    // (origin+pathname only) — never the raw webhookUrl which may contain
    // userinfo or query-string credentials.
    const deliveryId = (jobData as { deliveryId: string }).deliveryId;
    expect(mockEvents.sendMessage).toHaveBeenCalledWith(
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
    expect(mockEvents.sendMessage).toHaveBeenCalledWith(
      'webhook.outbound.dispatched',
      expect.objectContaining({
        webhookUrl: 'https://example.com/hook', // sanitized: no user:pass, no ?token=
      }),
    );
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
