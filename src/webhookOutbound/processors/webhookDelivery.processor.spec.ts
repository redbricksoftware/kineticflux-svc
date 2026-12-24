import { EventEmitter2 } from '@nestjs/event-emitter';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { jest as jestEsm } from '@jest/globals';
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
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
class DnsUnavailableError extends SsrfPolicyError {}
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
  DnsUnavailableError,
  RedirectPolicyError,
}));

const { WebhookDeliveryProcessor } = await import('./webhookDelivery.processor.js');
const { SecretRefService: SecretRefServiceCls } = await import('../../secretRefs/services/secretRef.service.js');
const { VaultUnavailableException } = await import('../../secretRefs/services/vault.client.js');
const { KFEventEmitterV2: KFEventEmitterV2Cls } = await import('../../shared/events/kfEventEmitterV2.service.js');
const { WebhookCircuitBreakerService: WebhookCircuitBreakerServiceCls } = await import('../services/webhookCircuitBreaker.service.js');
const { ShutdownCoordinator: ShutdownCoordinatorCls } = await import('../../shared/shutdownCoordinator.js');
const { UnrecoverableError: UnrecoverableErrorCls, DelayedError: DelayedErrorCls } = await import('bullmq');

// onApplicationBootstrap (registration with the shared shutdown coordinator)
// is unrelated to process()/onFailed()/breaker behaviour under test in this
// file — a no-op stub is sufficient. See shutdownCoordinator.spec.ts.
const mockShutdownCoordinator = { register: jest.fn() };

// RES-SVC-11: the processor now emits a terminal `webhook.outbound.permanently_failed`.
// The real one refuses a name that it does not like. (svc-083-03, svc-103-02)
const mockEvents = new KFEventEmitterV2(new EventEmitter2());
jest.spyOn(mockEvents, 'emit');

/**
 * RES-SVC-11r: a CLOSED breaker, so every pre-existing assertion in this file
 * keeps exercising the ordinary delivery path. The breaker's own behaviour is
 * covered in webhookCircuitBreaker.service.spec.ts (logic) and
 * webhookDelivery.breaker.int-spec.ts (BullMQ/Redis mechanics).
 */
const mockBreaker = {
  targetOf: jest.fn((organizationId: string, url: string) => {
    try {
      return `${organizationId}:${new URL(url).hostname.toLowerCase()}`;
    } catch {
      return null;
    }
  }),
  isOpen: jest.fn(() => Promise.resolve(false)),
  recordFailure: jest.fn(() => Promise.resolve(undefined)),
  recordSuccess: jest.fn(() => Promise.resolve(undefined)),
  cooldownDelayMs: jest.fn(() => 300_000),
};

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
      providers: [
        WebhookDeliveryProcessor,
        { provide: getRepositoryToken(WebhookDelivery), useValue: mockDeliveryRepo },
        { provide: SecretRefServiceCls, useValue: mockSecretRefService },
        { provide: KFEventEmitterV2Cls, useValue: mockEvents },
        { provide: WebhookCircuitBreakerServiceCls, useValue: mockBreaker },
        { provide: ShutdownCoordinatorCls, useValue: mockShutdownCoordinator },
      ],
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
    mockSecretRefService.resolve.mockRejectedValueOnce(new NotFoundException('not found'));
    await expect(processor.process(makeJob({ webhookSecretRefId: 'sr-1' }))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(pinned.fetchPinned).not.toHaveBeenCalled();
    expect(mockDeliveryRepo.save).toHaveBeenCalledWith(expect.objectContaining({ result: WebhookDeliveryResultENUM.ERROR }));
  });

  it.each([
    ['Vault does not answer', () => new VaultUnavailableException('Vault read timed out after 5000ms', 0)],
    ['the database does not answer', () => new Error('Connection terminated')],
    ['the vault is locked', () => new ConflictException({ code: 'VAULT_LOCKED' })],
  ])('tries again, and sends nothing unsigned, when %s for the signing secret (svc-121-02)', async (_name, err) => {
    mockSecretRefService.resolve.mockRejectedValueOnce(err());
    const failure: unknown = await processor.process(makeJob({ webhookSecretRefId: 'sr-1' })).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
    expect(pinned.fetchPinned).not.toHaveBeenCalled();
    expect(mockDeliveryRepo.save).not.toHaveBeenCalled();
  });

  it('tries again when DNS does not answer, and counts it for the breaker (svc-121-01)', async () => {
    pinned.fetchPinned.mockRejectedValueOnce(new DnsUnavailableError('webhookUrl: host not allowed'));
    const failure: unknown = await processor.process(makeJob()).catch((e: unknown) => e);
    expect(failure).not.toBeInstanceOf(UnrecoverableError);
    expect((failure as Error).message).toBe('The name of the receiver of the webhook could not be looked up');
    expect(mockDeliveryRepo.save).not.toHaveBeenCalled();
    expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('does not send a webhook again that was received when its row cannot be saved (svc-121-04)', async () => {
    const order: string[] = [];
    mockBreaker.recordSuccess.mockImplementationOnce(() => Promise.resolve(void order.push('breaker')));
    mockDeliveryRepo.save.mockImplementationOnce(() => {
      order.push('row');
      return Promise.reject(new Error('Connection terminated'));
    });
    await expect(processor.process(makeJob())).resolves.toBeUndefined();
    expect(order).toEqual(['breaker', 'row']);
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
      providers: [
        WebhookDeliveryProcessor,
        { provide: getRepositoryToken(WebhookDelivery), useValue: repo },
        { provide: SecretRefServiceCls, useValue: secretRefs },
        { provide: KFEventEmitterV2Cls, useValue: mockEvents },
        { provide: WebhookCircuitBreakerServiceCls, useValue: mockBreaker },
        { provide: ShutdownCoordinatorCls, useValue: mockShutdownCoordinator },
      ],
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
    expect(mockEvents.emit).not.toHaveBeenCalled();
  });

  it('puts no part of a credential in the row or the event (svc-954-01)', async () => {
    const text = `${'word '.repeat(195)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} was refused`;
    processor.onFailed(failedJob(5), new Error(text));
    await new Promise((r) => setImmediate(r));
    const written = JSON.stringify([repo.create.mock.calls, jest.mocked(mockEvents.emit).mock.calls]);
    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(written).toContain('word');
    expect(written).not.toContain('ghp_');
  });

  describe('keeps nothing of what a receiver or an error says, for it can repeat the address in any form (svc-122-05, D134)', () => {
    /** All that others can read: rows, events, logs, and what BullMQ stores of the error. */
    async function written(prepare: () => void): Promise<string> {
      const job = (): Job<WebhookDeliveryJobData> => ({ ...failedJob(5), data: makeJob({ webhookUrl: 'https://example.com/hooks/T0k3nABCDEFG?key=q-secret' }).data }) as Job<WebhookDeliveryJobData>;
      const logs = (['log', 'warn', 'error', 'debug'] as const).map((level) => jest.spyOn(Logger.prototype, level).mockImplementation());
      const random = jest.spyOn(Math, 'random').mockReturnValue(0);
      const kept: unknown[] = [];
      prepare();
      await processor.process(job()).catch((err: unknown) => {
        const { message, stack, cause } = err as Error;
        kept.push(message, stack, String(cause));
        processor.onFailed(job(), err as Error);
      });
      await new Promise((r) => setImmediate(r));
      const all = JSON.stringify([repo.create.mock.calls, jest.mocked(mockEvents.emit).mock.calls, logs.map((log) => log.mock.calls), kept]);
      for (const spy of [...logs, random]) spy.mockRestore();
      expect(kept).toHaveLength(3);
      return all;
    }

    it.each([
      ['as it is', 'Cannot POST /hooks/T0k3nABCDEFG'],
      ['cut by the receiver', 'Cannot POST /hooks/T0k3nABCDE'],
      ['in another case', 'NO ROUTE /HOOKS/T0K3NABCDEFG'],
      ['with a line break in it', 'Cannot POST /hooks/T0k3n\nABCDEFG'],
      ['escaped', '%2fhooks%2fT0k3nABCDEFG \\u002fT0k3nABCDEFG'],
    ])('an answer, %s', async (_name, body) => {
      const all = await written(() => respondWith({ ok: false, status: 404, body: `receiver-says ${body}` }));
      expect(all).toContain('The receiver answered with status 404');
      expect(all).toContain('Webhook returned 404');
      expect(all).not.toMatch(/T0k3n|q-secret|receiver-says|ABCDEFG/i);
    });

    it.each([
      ['a blocked address', () => new SsrfPolicyError('no T0k3nABCDEFG'), 'Webhook URL blocked by SSRF policy'],
      ['a redirect', () => new RedirectPolicyError('to T0k3nABCDEFG'), 'Webhook URL returned a redirect (not followed)'],
      ['a name that is not found', () => new DnsUnavailableError('no T0k3nABCDEFG'), 'could not be looked up'],
      ['a network error', () => new TypeError('fetch of T0k3nABCDEFG failed', { cause: Object.assign(new Error('T0k3nABCDEFG'), { code: 'ECONNRESET' }) }), 'did not answer (ECONNRESET)'],
      ['a timeout', () => new DOMException('T0k3nABCDEFG timed out', 'TimeoutError'), 'did not answer (TimeoutError)'],
      ['an error with a strange code', () => Object.assign(new Error('T0k3nABCDEFG'), { code: '/hooks/T0k3nABCDEFG' }), 'did not answer (unknown error)'],
    ])('%s', async (_name, error, said) => {
      const all = await written(() => pinned.fetchPinned.mockRejectedValueOnce(error()));
      expect(all).toContain(said);
      expect(all).not.toMatch(/T0k3n|q-secret/);
    });

    it('an error of svc itself', async () => {
      const all = await written(() => mockBreaker.isOpen.mockRejectedValueOnce(Object.assign(new Error('T0k3nABCDEFG'), { code: 'ETIMEDOUT' })));
      expect(all).toContain('Webhook not sent (ETIMEDOUT)');
      expect(all).not.toMatch(/T0k3n|q-secret/);
    });
  });

  it('writes the ERROR row and emits a terminal event once attempts are exhausted', async () => {
    processor.onFailed(failedJob(5), new Error('Webhook returned 503'));
    await new Promise((r) => setImmediate(r));

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org1', flowId: 'f1', flowRunId: 'r1', result: 'ERROR' }));
    expect(repo.save).toHaveBeenCalled();
    expect(mockEvents.emit).toHaveBeenCalledWith('webhook.outbound.permanently_failed', expect.objectContaining({ organizationId: 'org1', flowId: 'f1', flowRunId: 'r1', attempts: 5 }));
  });

  it('does not double-write the ERROR row for an UnrecoverableError, which already wrote its own', async () => {
    processor.onFailed(failedJob(1), new UnrecoverableErrorCls('Webhook URL blocked by SSRF policy'));
    await new Promise((r) => setImmediate(r));

    expect(repo.save).not.toHaveBeenCalled();
    // ...but the terminal event still fires — the delivery IS finished.
    expect(mockEvents.emit).toHaveBeenCalledWith('webhook.outbound.permanently_failed', expect.anything());
  });

  it('never throws out of the event-handler callback when the row write fails', async () => {
    repo.save.mockRejectedValueOnce(new Error('db down'));
    expect(() => {
      processor.onFailed(failedJob(5), new Error('boom'));
    }).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });

  it('RES-SVC-11r: ignores a DelayedError — a breaker deferral is not a failed delivery', async () => {
    // Reachable only if BullMQ's own DelayedError short-circuit ever regresses.
    // If it does, the damage is a bogus ERROR row plus a permanently_failed event
    // for a delivery that is still queued and will be retried, so the guard is
    // asserted independently of the library behaviour that makes it unreachable.
    processor.onFailed(failedJob(5), new DelayedErrorCls('webhook circuit breaker open for host=down.test'));
    await new Promise((r) => setImmediate(r));
    expect(repo.save).not.toHaveBeenCalled();
    expect(mockEvents.emit).not.toHaveBeenCalled();
  });
});

/**
 * RES-SVC-11r — the processor's side of the per-host circuit breaker.
 *
 * The BullMQ/Redis mechanics (attempt preservation, delayed-set landing, no
 * double-completion, cross-host isolation) are pinned against a REAL queue and
 * a real Redis in `webhookDelivery.breaker.int-spec.ts`; mocks cannot prove any
 * of those. What this block owns is the wiring: which breaker calls each
 * outcome makes, and that every fail-open branch really does deliver.
 */
describe('WebhookDeliveryProcessor — circuit breaker wiring (RES-SVC-11r)', () => {
  let processor: WebhookDeliveryProcessorType;
  const repo = { save: jest.fn(() => Promise.resolve({})), create: jest.fn((v: Partial<WebhookDelivery>) => v) };
  const secretRefs = { resolve: jest.fn() };

  /** A job carrying the `moveToDelayed` the breaker path drives. */
  function breakerJob(overrides: Partial<WebhookDeliveryJobData> = {}): Job<WebhookDeliveryJobData> & { moveToDelayed: jest.Mock } {
    const moveToDelayed = jest.fn(() => Promise.resolve(undefined));
    return { ...makeJob(overrides), id: 'job-1', moveToDelayed } as unknown as Job<WebhookDeliveryJobData> & { moveToDelayed: jest.Mock };
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    repo.save.mockResolvedValue({});
    repo.create.mockImplementation((v: Partial<WebhookDelivery>) => v);
    pinned.fetchPinned.mockImplementation((_url, _init, consume) => consume({ ok: true, status: 202, text: () => Promise.resolve('') } as unknown as UndiciResponse));
    mockBreaker.isOpen.mockResolvedValue(false);
    mockBreaker.cooldownDelayMs.mockReturnValue(300_000);

    const module = await Test.createTestingModule({
      providers: [
        WebhookDeliveryProcessor,
        { provide: getRepositoryToken(WebhookDelivery), useValue: repo },
        { provide: SecretRefServiceCls, useValue: secretRefs },
        { provide: KFEventEmitterV2Cls, useValue: mockEvents },
        { provide: WebhookCircuitBreakerServiceCls, useValue: mockBreaker },
        { provide: ShutdownCoordinatorCls, useValue: mockShutdownCoordinator },
      ],
    }).compile();
    processor = module.get(WebhookDeliveryProcessor);
  });

  describe('when the breaker is OPEN', () => {
    beforeEach(() => {
      mockBreaker.isOpen.mockResolvedValue(true);
    });

    it('defers the job and throws DelayedError WITHOUT touching the wire, the secret, or the delivery log', async () => {
      const job = breakerJob({ webhookSecretRefId: 'sr-1' });
      const err = await processor.process(job, 'tok-1').catch((e: unknown) => e);

      expect(err).toBeInstanceOf(DelayedErrorCls);
      // The gate runs ahead of ALL work — that is the saving, not just the fetch.
      expect(pinned.fetchPinned).not.toHaveBeenCalled();
      expect(secretRefs.resolve).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('passes the job token and a wake-up at least a full cooldown out', async () => {
      mockBreaker.cooldownDelayMs.mockReturnValue(300_000);
      const job = breakerJob();
      const before = Date.now();
      await processor.process(job, 'tok-1').catch(() => undefined);

      const [timestamp, token] = job.moveToDelayed.mock.calls[0] as [number, string];
      // The token is what lets the Lua's removeLock prove we still hold the job.
      expect(token).toBe('tok-1');
      expect(timestamp).toBeGreaterThanOrEqual(before + 300_000);
    });

    it('a deferral must NOT be counted as a host failure — it never reached the host', async () => {
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
      expect(mockBreaker.recordSuccess).not.toHaveBeenCalled();
    });

    it('FAILS OPEN with no job token — delivers rather than dropping a customer webhook', async () => {
      // Without a token `moveToDelayed` cannot prove lock ownership, so the job
      // cannot be parked. Delivering is the only safe remaining option.
      const job = breakerJob();
      await processor.process(job, undefined);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(pinned.fetchPinned).toHaveBeenCalled();
    });

    it('FAILS OPEN when moveToDelayed rejects — never throws DelayedError on a move that did not happen', async () => {
      // Throwing DelayedError here would make the worker skip moveToFailed for a
      // job still sitting in the active list: neither active-and-processing nor
      // delayed nor finished, rescued only by the stalled-job checker.
      const job = breakerJob();
      job.moveToDelayed.mockRejectedValueOnce(new Error('Missing lock for job job-1'));
      await expect(processor.process(job, 'tok-1')).resolves.toBeUndefined();
      expect(pinned.fetchPinned).toHaveBeenCalled();
    });

    it('FAILS OPEN on an unparseable webhookUrl — no host means no breaker', async () => {
      mockBreaker.targetOf.mockReturnValueOnce(null);
      const job = breakerJob({ webhookUrl: 'not a url' });
      await processor.process(job, 'tok-1');
      expect(mockBreaker.isOpen).not.toHaveBeenCalled();
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });
  });

  describe('when the breaker is CLOSED, it feeds back the host-health verdict', () => {
    it('a 2xx clears the breaker', async () => {
      await processor.process(breakerJob(), 'tok-1');
      expect(mockBreaker.recordSuccess).toHaveBeenCalledWith('org1:example.com');
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it('a 503 counts as a host failure', async () => {
      respondWith({ ok: false, status: 503 });
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).toHaveBeenCalledWith('org1:example.com');
      expect(mockBreaker.recordSuccess).not.toHaveBeenCalled();
    });

    it('a 429 counts as a host failure — the receiver explicitly asked us to back off', async () => {
      respondWith({ ok: false, status: 429 });
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).toHaveBeenCalledWith('org1:example.com');
    });

    it('a 400 counts as NEITHER — one org’s bad payload must not defer every other org on a shared host', async () => {
      respondWith({ ok: false, status: 400 });
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
      expect(mockBreaker.recordSuccess).not.toHaveBeenCalled();
    });

    it('a transient network error counts as a host failure', async () => {
      pinned.fetchPinned.mockRejectedValueOnce(new Error('ECONNRESET'));
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).toHaveBeenCalledWith('org1:example.com');
    });

    it('an SSRF block counts as NEITHER — a per-flow config error says nothing about the host', async () => {
      pinned.fetchPinned.mockRejectedValueOnce(new SsrfPolicyError('webhookUrl: host not allowed'));
      await processor.process(breakerJob(), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it('an unresolvable signing secret counts as NEITHER', async () => {
      secretRefs.resolve.mockRejectedValueOnce(new NotFoundException('not found'));
      await processor.process(breakerJob({ webhookSecretRefId: 'sr-1' }), 'tok-1').catch(() => undefined);
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it('never defers', async () => {
      const job = breakerJob();
      await processor.process(job, 'tok-1');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });
  });
});
