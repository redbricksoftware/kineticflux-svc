import { jest as jestEsm } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Job, UnrecoverableError } from 'bullmq';
import type { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import type { WebhookDeliveryProcessor as WebhookDeliveryProcessorType } from './webhookDelivery.processor.js';

const network = {
  assertPublicUrlAsync: jest.fn(),
  signWebhookBody: jest.fn(() => 'sha256=deadbeef'),
};

jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: network.assertPublicUrlAsync,
  signWebhookBody: network.signWebhookBody,
}));

const { WebhookDeliveryProcessor } = await import('./webhookDelivery.processor.js');
const { SecretRefService: SecretRefServiceCls } = await import('../../secretRefs/services/secretRef.service.js');

function makeJob(overrides: Partial<WebhookDeliveryJobData> = {}): Job<WebhookDeliveryJobData> {
  return {
    data: {
      deliveryId: 'd1',
      flowRunId: 'r1',
      flowId: 'f1',
      organizationId: 'org1',
      webhookUrl: 'https://example.com/hook',
      webhookSecretRefId: null,
      body: {
        event: 'run.terminal',
        flowId: 'f1',
        flowRunId: 'r1',
        status: 'SUCCEEDED',
        attempt: 1,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        error: null,
        totalCostMicros: '0',
        triggeredBy: 'WEBHOOK',
        timestamp: '2026-05-28T00:00:00Z',
      },
      ...overrides,
    },
  } as Job<WebhookDeliveryJobData>;
}

describe('WebhookDeliveryProcessor', () => {
  let processor: WebhookDeliveryProcessorType;
  const mockDeliveryRepo = { save: jest.fn().mockResolvedValue(undefined), create: jest.fn((v: Partial<WebhookDelivery>) => v) };
  const mockSecretRefService = { resolve: jest.fn() };
  const fetchMock = jest.fn();

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDeliveryRepo.save.mockResolvedValue(undefined);
    mockDeliveryRepo.create.mockImplementation((v: Partial<WebhookDelivery>) => v);
    network.assertPublicUrlAsync.mockResolvedValue(undefined);
    network.signWebhookBody.mockReturnValue('sha256=deadbeef');
    global.fetch = fetchMock;
    fetchMock.mockResolvedValue({ ok: true, status: 202, text: () => Promise.resolve('') });

    const module = await Test.createTestingModule({
      providers: [WebhookDeliveryProcessor, { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo }, { provide: SecretRefServiceCls, useValue: mockSecretRefService }],
    }).compile();
    processor = module.get<WebhookDeliveryProcessorType>(WebhookDeliveryProcessor);
  });

  it('validates the URL with assertPublicUrlAsync (SSRF, every env)', async () => {
    await processor.process(makeJob());
    expect(network.assertPublicUrlAsync).toHaveBeenCalledWith('https://example.com/hook', 'webhookUrl');
  });

  it('fails closed and records ERROR when SSRF check rejects', async () => {
    network.assertPublicUrlAsync.mockRejectedValueOnce(new Error('private IP'));
    await expect(processor.process(makeJob())).rejects.toThrow('private IP');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 0 }));
  });

  it('throws UnrecoverableError on an SSRF block so BullMQ does NOT retry (permanent failure)', async () => {
    network.assertPublicUrlAsync.mockRejectedValueOnce(new Error('private IP'));
    // A blocked private URL is permanent — the URL will not change between
    // retries, so the job must move straight to failed (no 5x backoff storm).
    await expect(processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('does not sign when no secret ref is configured', async () => {
    await processor.process(makeJob({ webhookSecretRefId: null }));
    expect(mockSecretRefService.resolve).not.toHaveBeenCalled();
    expect(network.signWebhookBody).not.toHaveBeenCalled();
    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.com/hook');
    expect((opts.headers as Record<string, string>)['X-KF-Signature']).toBeUndefined();
  });

  it('resolves the secret and sets X-KF-Signature when a secret ref is configured', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('topsecret');
    await processor.process(makeJob({ webhookSecretRefId: 'sr-1' }));
    expect(mockSecretRefService.resolve).toHaveBeenCalledWith('org1', 'sr-1');
    expect(network.signWebhookBody).toHaveBeenCalledWith(expect.any(String), 'topsecret');
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((opts.headers as Record<string, string>)['X-KF-Signature']).toBe('sha256=deadbeef');
  });

  it('fails closed (records ERROR, throws UnrecoverableError, no fetch) when signing secret is unresolvable', async () => {
    mockSecretRefService.resolve.mockRejectedValueOnce(new Error('not found'));
    // A misconfigured/missing signing secret is permanent — never deliver
    // unsigned, and don't burn 5 retries on a config error.
    await expect(processor.process(makeJob({ webhookSecretRefId: 'sr-1' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR }));
  });

  it('fails closed with UnrecoverableError when signing secret resolves empty', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('');
    await expect(processor.process(makeJob({ webhookSecretRefId: 'sr-1' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('records ACCEPTED with a REDACTED signature header on a 2xx response', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('topsecret');
    await processor.process(makeJob({ webhookSecretRefId: 'sr-1' }));
    // W2: the full HMAC is not stored — only the algorithm prefix + "…" so
    // delivery-log readers cannot replay authenticated webhook calls.
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        result: WebhookDeliveryResultENUM.ACCEPTED,
        sigHeader: 'sha256=…',
        direction: 'outbound',
      }),
    );
  });

  it('records latencyMs as a number (not null) on successful delivery', async () => {
    await processor.process(makeJob());
    const [[saved]] = mockDeliveryRepo.save.mock.calls as [[Record<string, unknown>]];
    expect(typeof saved['latencyMs']).toBe('number');
    expect(saved['latencyMs']).toBeGreaterThanOrEqual(0);
  });

  it('records ERROR and throws on a non-2xx response (BullMQ retries)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: () => Promise.resolve('boom') });
    await expect(processor.process(makeJob())).rejects.toThrow('Webhook returned 500');
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 500 }));
  });

  it('a non-2xx response is RETRYABLE — it must NOT be an UnrecoverableError (transient failures keep retrying)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, text: () => Promise.resolve('unavailable') });
    await expect(processor.process(makeJob())).rejects.not.toBeInstanceOf(UnrecoverableError);
  });

  it('a transient network error is RETRYABLE — not an UnrecoverableError', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    const err = await processor.process(makeJob()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });
});
