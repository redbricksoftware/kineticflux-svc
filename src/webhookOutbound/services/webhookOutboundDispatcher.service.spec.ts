import { Test } from '@nestjs/testing';
import { WebhookOutboundDispatcherService } from './webhookOutboundDispatcher.service.js';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { getQueueToken } from '@nestjs/bullmq';

describe('WebhookOutboundDispatcherService', () => {
  let service: WebhookOutboundDispatcherService;
  const mockFlowRepo = { findOne: jest.fn() };
  const mockFlowRunRepo = { findOne: jest.fn() };
  const mockDeliveryRepo = { save: jest.fn(), create: jest.fn((v) => v) };
  const mockQueue = { add: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        WebhookOutboundDispatcherService,
        { provide: getRepositoryToken(Flow, 'read'), useValue: mockFlowRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: mockFlowRunRepo },
        { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo },
        { provide: getQueueToken('webhooks-delivery'), useValue: mockQueue },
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

    expect(mockQueue.add).toHaveBeenCalledWith(
      'deliver',
      expect.objectContaining({
        flowRunId: 'r1',
        flowId: 'f1',
        organizationId: 'org1',
        webhookUrl: 'https://example.com/hook',
        webhookSecretRefId: null,
        body: expect.objectContaining({
          event: 'run.terminal',
          status: 'FAILED',
          attempt: 1,
          durationMs: 5000,
          totalCostMicros: '500',
          triggeredBy: 'WEBHOOK',
          error: { code: 'TIMEOUT', message: 'Timed out' },
        }),
      }),
      expect.objectContaining({
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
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

    expect(mockQueue.add).toHaveBeenCalledWith(
      'deliver',
      expect.objectContaining({
        webhookSecretRefId: 'secret-ref-1',
        body: expect.objectContaining({
          status: 'SUCCEEDED',
          attempt: 1,
          durationMs: null,
          error: null,
        }),
      }),
      expect.anything(),
    );
  });
});
