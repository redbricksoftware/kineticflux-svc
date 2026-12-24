import { ConflictException, type ExecutionContext, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { SseGatewayInternalGuard } from './sse-gateway-internal.guard.js';

const DEDICATED = 'sse-gateway-dedicated-token-123456';
const DEDICATED_PREV = 'sse-gateway-previous-token-1234567';
const LEGACY = 'legacy-svc-internal-token-12345678';
const PATH = '/internal/runs/00000000-0000-0000-0000-000000000001/owner';

function makeRequest(bearer: string, opts: { signedWith?: string; sigVersion?: string } = {}): ExecutionContext {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const signedWith = opts.signedWith ?? bearer;
  const sig = createHmac('sha256', signedWith)
    .update(`GET\n${PATH}\n${ts}\n${nonce}\n${createHash('sha256').update('').digest('hex')}`)
    .digest('hex');
  const headers: Record<string, string> = {
    authorization: `Bearer ${bearer}`,
    'x-internal-signature': sig,
    'x-internal-timestamp': ts,
    'x-internal-nonce': nonce,
  };
  if (opts.sigVersion !== 'absent') {
    headers['x-internal-sig-version'] = opts.sigVersion ?? '2';
  }
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, method: 'GET', url: PATH, ip: '10.0.0.10' }),
    }),
  } as unknown as ExecutionContext;
}

describe('SseGatewayInternalGuard (High #5)', () => {
  let redisSet: jest.Mock;
  let guard: SseGatewayInternalGuard;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    delete process.env.SSE_GATEWAY_INTERNAL_TOKEN;
    delete process.env.SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS;
    delete process.env.SVC_INTERNAL_TOKEN;
    delete process.env.SVC_INTERNAL_TOKEN_PREVIOUS;
    redisSet = jest.fn().mockResolvedValue('OK');
    guard = new SseGatewayInternalGuard({ set: redisSet } as never);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.SSE_GATEWAY_INTERNAL_TOKEN;
    delete process.env.SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS;
    delete process.env.SVC_INTERNAL_TOKEN;
    delete process.env.SVC_INTERNAL_TOKEN_PREVIOUS;
    jest.restoreAllMocks();
  });

  it('when SSE_GATEWAY_INTERNAL_TOKEN is set: accepts it, accepts _PREVIOUS with warning, and rejects SVC_INTERNAL_TOKEN', async () => {
    process.env.SSE_GATEWAY_INTERNAL_TOKEN = DEDICATED;
    process.env.SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS = DEDICATED_PREV;
    process.env.SVC_INTERNAL_TOKEN = LEGACY;

    await expect(guard.canActivate(makeRequest(DEDICATED))).resolves.toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();

    await expect(guard.canActivate(makeRequest(DEDICATED_PREV))).resolves.toBe(true);
    await expect(guard.canActivate(makeRequest(DEDICATED_PREV))).resolves.toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS'));

    // True isolation: legacy runner token is refused once dedicated token is configured.
    await expect(guard.canActivate(makeRequest(LEGACY))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('when SSE_GATEWAY_INTERNAL_TOKEN is unset: falls back to SVC_INTERNAL_TOKEN with rate-limited warning', async () => {
    process.env.SVC_INTERNAL_TOKEN = LEGACY;

    await expect(guard.canActivate(makeRequest(LEGACY))).resolves.toBe(true);
    await expect(guard.canActivate(makeRequest(LEGACY))).resolves.toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to legacy SVC_INTERNAL_TOKEN'));
  });

  it('when neither token is configured: throws retryable 503 ServiceUnavailableException', async () => {
    await expect(guard.canActivate(makeRequest(LEGACY))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects replayed nonces with 409 ConflictException', async () => {
    process.env.SSE_GATEWAY_INTERNAL_TOKEN = DEDICATED;
    redisSet.mockResolvedValueOnce(null);
    await expect(guard.canActivate(makeRequest(DEDICATED))).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects non-v2 signatures and bad HMAC with 401 UnauthorizedException', async () => {
    process.env.SSE_GATEWAY_INTERNAL_TOKEN = DEDICATED;
    await expect(guard.canActivate(makeRequest(DEDICATED, { sigVersion: '1' }))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard.canActivate(makeRequest(DEDICATED, { signedWith: 'wrong-key' }))).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
