import { jest as jestEsm } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Job, UnrecoverableError } from 'bullmq';
import type { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import type { WebhookDeliveryProcessor as WebhookDeliveryProcessorType } from './webhookDelivery.processor.js';
import type { Response as UndiciResponse } from 'undici';

const network = {
  signWebhookBody: jest.fn(() => 'sha256=deadbeef'),
};

jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  signWebhookBody: network.signWebhookBody,
}));

// SsrfPolicyError / RedirectPolicyError must be real class instances so the
// processor's `err instanceof X` branches work; fetchPinned is mocked so we can
// drive the success path and the SSRF-block / redirect-block / transient-error
// paths. Both MUST be exported from the mock — the processor evaluates
// `err instanceof RedirectPolicyError` on EVERY caught error, so an undefined
// export would throw "Right-hand side of instanceof is not callable".
class SsrfPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}
class RedirectPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedirectPolicyError';
  }
}

const pinned = {
  // (rawUrl, init, consume, options) — mirrors the real fetchPinned signature.
  fetchPinned: jest.fn((_url: string, _init: unknown, consume: (resp: UndiciResponse) => Promise<unknown>) => consume({ ok: true, status: 202, text: () => Promise.resolve('') } as unknown as UndiciResponse)),
};

jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  fetchPinned: pinned.fetchPinned,
  SsrfPolicyError,
  RedirectPolicyError,
}));

const { WebhookDeliveryProcessor } = await import('./webhookDelivery.processor.js');
const { SecretRefService: SecretRefServiceCls } = await import('../../secretRefs/services/secretRef.service.js');
const { KFEventEmitterV2: KFEventEmitterV2Cls } = await import('../../shared/events/kfEventEmitterV2.service.js');
const { UnrecoverableError: UnrecoverableErrorCls } = await import('bullmq');

// RES-SVC-11: the processor now emits a terminal `webhook.outbound.permanentlyFailed`.
const mockEvents = { sendMessage: jest.fn(() => Promise.resolve(undefined)) };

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

/** Drives fetchPinned to invoke its consume callback against a stub Response. */
function respondWith(resp: { ok: boolean; status: number; body?: string }): void {
  pinned.fetchPinned.mockImplementationOnce((_url, _init, consume) =>
    consume({
      ok: resp.ok,
      status: resp.status,
      text: () => Promise.resolve(resp.body ?? ''),
    } as unknown as UndiciResponse),
  );
}

describe('WebhookDeliveryProcessor', () => {
  let processor: WebhookDeliveryProcessorType;
  const mockDeliveryRepo = { save: jest.fn().mockResolvedValue(undefined), create: jest.fn((v: Partial<WebhookDelivery>) => v) };
  const mockSecretRefService = { resolve: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDeliveryRepo.save.mockResolvedValue(undefined);
    mockDeliveryRepo.create.mockImplementation((v: Partial<WebhookDelivery>) => v);
    network.signWebhookBody.mockReturnValue('sha256=deadbeef');
    pinned.fetchPinned.mockImplementation((_url, _init, consume) => consume({ ok: true, status: 202, text: () => Promise.resolve('') } as unknown as UndiciResponse));

    const module = await Test.createTestingModule({
      providers: [WebhookDeliveryProcessor, { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo }, { provide: SecretRefServiceCls, useValue: mockSecretRefService }, { provide: KFEventEmitterV2Cls, useValue: mockEvents }],
    }).compile();
    processor = module.get<WebhookDeliveryProcessorType>(WebhookDeliveryProcessor);
  });

  it('delivers via fetchPinned (single-resolution IP pinning) with the field hint', async () => {
    await processor.process(makeJob());
    const [url, , , options] = pinned.fetchPinned.mock.calls[0] as unknown as [string, unknown, unknown, { field?: string }];
    expect(url).toBe('https://example.com/hook');
    expect(options).toMatchObject({ field: 'webhookUrl' });
  });

  it("SVC-SEC-080: passes redirect:'error' so the delivery NEVER follows a redirect (belt-and-suspenders)", async () => {
    await processor.process(makeJob());
    const [, init] = pinned.fetchPinned.mock.calls[0] as unknown as [string, { redirect?: string; method?: string }];
    expect(init.redirect).toBe('error');
    expect(init.method).toBe('POST');
  });

  it('SVC-SEC-080: a redirect (RedirectPolicyError) fails closed as a permanent UnrecoverableError + records ERROR', async () => {
    pinned.fetchPinned.mockRejectedValueOnce(new RedirectPolicyError('webhookUrl: redirect not allowed (status 302)'));
    await expect(processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 0 }));
  });

  it('fails closed and records ERROR when fetchPinned rejects with an SSRF policy error', async () => {
    pinned.fetchPinned.mockRejectedValueOnce(new SsrfPolicyError('webhookUrl: host not allowed'));
    await expect(processor.process(makeJob())).rejects.toThrow(/SSRF/);
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 0 }));
  });

  it('throws UnrecoverableError on an SSRF block so BullMQ does NOT retry (permanent failure)', async () => {
    pinned.fetchPinned.mockRejectedValueOnce(new SsrfPolicyError('webhookUrl: host not allowed'));
    await expect(processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('DNS-rebinding: a host that passes the initial resolve but pins to a blocked IP fails closed (UnrecoverableError)', async () => {
    // fetchPinned validates the RESOLVED IPs and throws SsrfPolicyError before any
    // socket opens — modelling a rebinding host whose record flipped to a private
    // IP. The processor must classify this as permanent and never deliver.
    pinned.fetchPinned.mockRejectedValueOnce(new SsrfPolicyError('webhookUrl: host not allowed'));
    await expect(processor.process(makeJob({ webhookUrl: 'https://rebind.attacker.test/hook' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 0 }));
  });

  it('does not sign when no secret ref is configured', async () => {
    await processor.process(makeJob({ webhookSecretRefId: null }));
    expect(mockSecretRefService.resolve).not.toHaveBeenCalled();
    expect(network.signWebhookBody).not.toHaveBeenCalled();
    const [url, init] = pinned.fetchPinned.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://example.com/hook');
    expect(init.headers['X-KF-Signature']).toBeUndefined();
  });

  it('resolves the secret and sets X-KF-Signature when a secret ref is configured', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('topsecret');
    await processor.process(makeJob({ webhookSecretRefId: 'sr-1' }));
    expect(mockSecretRefService.resolve).toHaveBeenCalledWith('org1', 'sr-1');
    expect(network.signWebhookBody).toHaveBeenCalledWith(expect.any(String), 'topsecret');
    const [, init] = pinned.fetchPinned.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(init.headers['X-KF-Signature']).toBe('sha256=deadbeef');
  });

  it('fails closed (records ERROR, throws UnrecoverableError, no fetch) when signing secret is unresolvable', async () => {
    mockSecretRefService.resolve.mockRejectedValueOnce(new Error('not found'));
    await expect(processor.process(makeJob({ webhookSecretRefId: 'sr-1' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(pinned.fetchPinned).not.toHaveBeenCalled();
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR }));
  });

  it('fails closed with UnrecoverableError when signing secret resolves empty', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('');
    await expect(processor.process(makeJob({ webhookSecretRefId: 'sr-1' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(pinned.fetchPinned).not.toHaveBeenCalled();
  });

  it('records ACCEPTED with a REDACTED signature header on a 2xx response', async () => {
    mockSecretRefService.resolve.mockResolvedValueOnce('topsecret');
    await processor.process(makeJob({ webhookSecretRefId: 'sr-1' }));
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ACCEPTED, direction: 'outbound' }));

    const savedRows = mockDeliveryRepo.save.mock.calls as unknown as Array<[Record<string, unknown>]>;
    const accepted = savedRows.map(([row]) => row).find((row) => row['result'] === WebhookDeliveryResultENUM.ACCEPTED);
    // `sha256=` (the public algorithm label) + `…` + an 8-hex-char
    // non-reversible correlation fingerprint (MED-1). The signed digest
    // ('sha256=deadbeef', see the signWebhookBody mock) must NOT survive.
    expect(accepted?.['sigHeader']).toMatch(/^sha256=…[0-9a-f]{8}$/);
    expect(accepted?.['sigHeader']).not.toContain('deadbeef');
  });

  it('records latencyMs as a number (not null) on successful delivery', async () => {
    await processor.process(makeJob());
    const [[saved]] = mockDeliveryRepo.save.mock.calls as [[Record<string, unknown>]];
    expect(typeof saved['latencyMs']).toBe('number');
    expect(saved['latencyMs']).toBeGreaterThanOrEqual(0);
  });

  it('records ERROR and throws on a non-2xx response (BullMQ retries)', async () => {
    respondWith({ ok: false, status: 500, body: 'boom' });
    await expect(processor.process(makeJob())).rejects.toThrow('Webhook returned 500');
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR, status: 500 }));
  });

  it('a non-2xx response is RETRYABLE — it must NOT be an UnrecoverableError (transient failures keep retrying)', async () => {
    respondWith({ ok: false, status: 503, body: 'unavailable' });
    await expect(processor.process(makeJob())).rejects.not.toBeInstanceOf(UnrecoverableError);
  });

  it('a transient network error is RETRYABLE — not an UnrecoverableError', async () => {
    pinned.fetchPinned.mockRejectedValueOnce(new Error('ECONNRESET'));
    const err = await processor.process(makeJob()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });
});

/**
 * RES-SVC-11. The transient path throws so BullMQ retries and writes NO
 * `webhook_deliveries` row — so the customer-visible delivery log was blind to
 * the most common failure there is, and when the last attempt gave up nothing
 * recorded that either: the job vanished into `removeOnFail`.
 */
describe('WebhookDeliveryProcessor — terminal failure hook (RES-SVC-11)', () => {
  let processor: WebhookDeliveryProcessorType & { onFailed: (job: Job<WebhookDeliveryJobData> | undefined, err: Error) => void };
  const repo = { save: jest.fn(() => Promise.resolve({})), create: jest.fn((v: Partial<WebhookDelivery>) => v) };
  const secretRefs = { resolveSecretValue: jest.fn(() => Promise.resolve(null)) };

  beforeEach(async () => {
    jest.clearAllMocks();
    repo.save.mockResolvedValue({});
    const module = await Test.createTestingModule({
      providers: [WebhookDeliveryProcessor, { provide: getRepositoryToken(WebhookDelivery), useValue: repo }, { provide: SecretRefServiceCls, useValue: secretRefs }, { provide: KFEventEmitterV2Cls, useValue: mockEvents }],
    }).compile();
    processor = module.get(WebhookDeliveryProcessor);
  });

  /** A minimal BullMQ job shape for the failed-event hook. */
  function failedJob(attemptsMade: number, attempts = 5): Job<WebhookDeliveryJobData> {
    return { ...makeJob(), attemptsMade, opts: { attempts } } as unknown as Job<WebhookDeliveryJobData>;
  }

  it('stays silent while retries remain — the job is not finished yet', async () => {
    processor.onFailed(failedJob(2), new Error('ECONNRESET'));
    await new Promise((r) => setImmediate(r));
    expect(repo.save).not.toHaveBeenCalled();
    expect(mockEvents.sendMessage).not.toHaveBeenCalled();
  });

  it('writes the ERROR row and emits a terminal event once attempts are exhausted', async () => {
    processor.onFailed(failedJob(5), new Error('Webhook returned 503'));
    await new Promise((r) => setImmediate(r));

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org1', flowId: 'f1', flowRunId: 'r1', result: 'ERROR' }));
    expect(repo.save).toHaveBeenCalled();
    expect(mockEvents.sendMessage).toHaveBeenCalledWith('webhook.outbound.permanentlyFailed', expect.objectContaining({ organizationId: 'org1', flowId: 'f1', flowRunId: 'r1', attempts: 5 }));
  });

  it('does not double-write the ERROR row for an UnrecoverableError, which already wrote its own', async () => {
    processor.onFailed(failedJob(1), new UnrecoverableErrorCls('Webhook URL blocked by SSRF policy'));
    await new Promise((r) => setImmediate(r));

    expect(repo.save).not.toHaveBeenCalled();
    // ...but the terminal event still fires — the delivery IS finished.
    expect(mockEvents.sendMessage).toHaveBeenCalledWith('webhook.outbound.permanentlyFailed', expect.anything());
  });

  it('never throws out of the event-handler callback when the row write fails', async () => {
    repo.save.mockRejectedValueOnce(new Error('db down'));
    expect(() => {
      processor.onFailed(failedJob(5), new Error('boom'));
    }).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});
