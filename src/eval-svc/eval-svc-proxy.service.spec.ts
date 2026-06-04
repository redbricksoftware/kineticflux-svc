/**
 * Unit tests for EvalSvcProxyService.
 *
 * validateStatus contract (Option B):
 *   The service does NOT set validateStatus: () => true on axios.create().
 *   Axios throws AxiosError for non-2xx JSON responses, routing through toHttp
 *   → fromUpstream. Tests for those branches use nock to trigger real HTTP errors.
 *
 *   forwardStream() sets validateStatus: () => true per-call so the controller
 *   can inspect upstream.status and emit a well-formed SSE error frame.
 */
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException, HttpException, type Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import nock from 'nock';
import { AxiosError, type InternalAxiosRequestConfig, AxiosResponse } from 'axios';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';

/**
 * The private surface of EvalSvcProxyService that these unit tests exercise
 * directly (error-mapping branches that are awkward to drive end-to-end).
 */
interface ProxyInternals {
  toHttp(err: unknown, path: string): HttpException;
  fromUpstream(res: AxiosResponse, path: string): HttpException;
  logger: Logger;
}

/** Reaches the private error-mapping members via one typed boundary cast. */
function internals(svc: EvalSvcProxyService): ProxyInternals {
  return svc as unknown as ProxyInternals;
}

/** Build a minimal AxiosError for use in toHttp branch tests. */
function makeAxiosError(opts: { code?: string; status?: number; responseBody?: unknown }): AxiosError {
  const err = new AxiosError('test error', opts.code);
  if (opts.status !== undefined) {
    err.response = {
      status: opts.status,
      data: opts.responseBody ?? {},
      headers: {},
      config: err.config ?? ({} as InternalAxiosRequestConfig),
      statusText: String(opts.status),
    };
  }
  return err;
}

describe('EvalSvcProxyService', () => {
  const baseUrl = 'http://eval-svc.test';
  const internalToken = 'test-internal-token';
  let svc: EvalSvcProxyService;

  beforeAll(() => {
    nock.disableNetConnect();
  });

  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });

  beforeEach(() => {
    process.env.EVAL_SVC_BASE_URL = baseUrl;
    process.env.EVAL_INTERNAL_TOKEN = internalToken;
    svc = new EvalSvcProxyService();
  });

  afterEach(() => {
    delete process.env.EVAL_SVC_BASE_URL;
    delete process.env.EVAL_INTERNAL_TOKEN;
    delete process.env.EVAL_SVC_TIMEOUT_MS;
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  // ─── toHttp — private method branches ────────────────────────────────

  describe('toHttp — ECONNABORTED (timeout)', () => {
    it('returns GatewayTimeoutException', () => {
      const result = internals(svc).toHttp(makeAxiosError({ code: 'ECONNABORTED' }), '/test');
      expect(result).toBeInstanceOf(GatewayTimeoutException);
    });
  });

  describe('toHttp — ETIMEDOUT (timeout)', () => {
    it('returns GatewayTimeoutException', () => {
      const result = internals(svc).toHttp(makeAxiosError({ code: 'ETIMEDOUT' }), '/test');
      expect(result).toBeInstanceOf(GatewayTimeoutException);
    });
  });

  describe('toHttp — AxiosError with response', () => {
    it('delegates to fromUpstream for 4xx', () => {
      const err = makeAxiosError({ status: 404, responseBody: { message: 'not found' } });
      const result = internals(svc).toHttp(err, '/resource');
      expect(result).toBeInstanceOf(NotFoundException);
    });

    it('delegates to fromUpstream for 5xx', () => {
      const err = makeAxiosError({ status: 500, responseBody: { message: 'boom' } });
      const result = internals(svc).toHttp(err, '/resource');
      expect(result).toBeInstanceOf(BadGatewayException);
    });
  });

  describe('toHttp — AxiosError without response (ECONNREFUSED)', () => {
    it('returns BadGatewayException', () => {
      const result = internals(svc).toHttp(makeAxiosError({ code: 'ECONNREFUSED' }), '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });
  });

  describe('toHttp — non-Axios errors', () => {
    it('returns BadGatewayException for a thrown string', () => {
      const result = internals(svc).toHttp('something went wrong', '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('returns BadGatewayException for a thrown plain object', () => {
      const result = internals(svc).toHttp({ weird: true }, '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('returns BadGatewayException for a thrown generic Error', () => {
      const result = internals(svc).toHttp(new Error('unexpected'), '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('logs the original error for non-Axios throws', () => {
      const original = new Error('unexpected');
      const loggerError = jest.spyOn(internals(svc).logger, 'error');
      internals(svc).toHttp(original, '/test');
      expect(loggerError).toHaveBeenCalledWith(original);
    });
  });

  // ─── fromUpstream — full status routing matrix ────────────────────────

  describe('fromUpstream status routing', () => {
    const cases: Array<[number, new (...args: never[]) => HttpException]> = [
      [400, BadRequestException],
      [401, UnauthorizedException],
      [403, ForbiddenException],
      [404, NotFoundException],
      [409, ConflictException],
      [500, BadGatewayException],
      [503, BadGatewayException],
    ];

    for (const [status, ExceptionClass] of cases) {
      it(`maps ${status} to ${ExceptionClass.name}`, () => {
        const fakeResponse = {
          status,
          data: { message: 'oops' },
          headers: {},
          config: {},
          statusText: String(status),
        } as AxiosResponse;

        const result = internals(svc).fromUpstream(fakeResponse, '/path');
        expect(result).toBeInstanceOf(ExceptionClass);
      });
    }
  });

  // ─── L1: fromUpstream — 5xx body redaction ───────────────────────────

  describe('fromUpstream — 5xx body redaction (L1)', () => {
    it('does NOT include raw body fields in the 5xx exception detail', () => {
      const fakeResponse = {
        status: 500,
        data: { message: 'internal error', stack: 'at line 42 /eval-svc/secret-path.ts', internalPath: '/secret' },
        headers: {},
        config: {},
        statusText: '500',
      } as AxiosResponse;

      const result = internals(svc).fromUpstream(fakeResponse, '/judge');
      const response = result.getResponse() as Record<string, unknown>;
      // detail should only contain upstreamStatus and upstreamPath
      expect(response['upstreamStatus']).toBe(500);
      expect(response['upstreamPath']).toBe('/judge');
      expect(response['stack']).toBeUndefined();
      expect(response['internalPath']).toBeUndefined();
    });

    it('includes full body for 4xx (validation errors)', () => {
      const fakeResponse = {
        status: 400,
        data: { message: 'name is required', code: 'VALIDATION_FAILED' },
        headers: {},
        config: {},
        statusText: '400',
      } as AxiosResponse;

      const result = internals(svc).fromUpstream(fakeResponse, '/test-cases');
      const response = result.getResponse() as Record<string, unknown>;
      expect(response['code']).toBe('VALIDATION_FAILED');
      expect(response['upstreamStatus']).toBe(400);
    });

    it('server-side logs the raw body on 5xx', () => {
      const loggerError = jest.spyOn(internals(svc).logger, 'error');
      const fakeResponse = {
        status: 502,
        data: { message: 'bad gateway', stack: 'secret stack' },
        headers: {},
        config: {},
        statusText: '502',
      } as AxiosResponse;

      internals(svc).fromUpstream(fakeResponse, '/path');
      expect(loggerError).toHaveBeenCalledWith('eval-svc 5xx', expect.objectContaining({ upstreamStatus: 502 }));
    });
  });

  // ─── forward — happy path via nock ───────────────────────────────────

  describe('forward', () => {
    // ASMISC-18: identity is forwarded as X-Kf-User-Id, NOT the raw Cookie jar.
    it('sends Authorization Bearer and X-Kf-User-Id (not Cookie)', async () => {
      nock(baseUrl)
        .get('/test-cases')
        .matchHeader('Authorization', `Bearer ${internalToken}`)
        .matchHeader('X-Kf-User-Id', 'user-123')
        .matchHeader('Cookie', (val) => val === undefined)
        .reply(200, { items: [] });

      const result = await svc.forward({
        method: 'GET',
        path: '/test-cases',
        userId: 'user-123',
      });

      expect(result.status).toBe(200);
      expect(result.data).toEqual({ items: [] });
    });

    it('omits X-Kf-User-Id header when no userId is provided', async () => {
      nock(baseUrl)
        .get('/health')
        .matchHeader('Authorization', `Bearer ${internalToken}`)
        .matchHeader('X-Kf-User-Id', (val) => val === undefined)
        .reply(200, { ok: true });

      const result = await svc.forward({ method: 'GET', path: '/health' });
      expect(result.data).toEqual({ ok: true });
    });

    it('passes body on POST and returns the response', async () => {
      nock(baseUrl).post('/test-cases', { name: 'my test' }).matchHeader('Authorization', `Bearer ${internalToken}`).reply(201, { id: 'tc-123' });

      const result = await svc.forward({
        method: 'POST',
        path: '/test-cases',
        body: { name: 'my test' },
      });

      expect(result.status).toBe(201);
      expect(result.data).toEqual({ id: 'tc-123' });
    });

    it('forwards query params', async () => {
      nock(baseUrl).get('/test-cases').query({ limit: '10' }).reply(200, []);

      const result = await svc.forward({
        method: 'GET',
        path: '/test-cases',
        params: { limit: '10' },
      });

      expect(result.status).toBe(200);
      expect(result.data).toEqual([]);
    });

    it('throws (via toHttp) on non-2xx — axios default behaviour (Option B)', async () => {
      nock(baseUrl).get('/missing').reply(404, { message: 'not found' });

      await expect(svc.forward({ method: 'GET', path: '/missing' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws GatewayTimeoutException when upstream exceeds EVAL_SVC_TIMEOUT_MS', async () => {
      // Use a very short timeout so the test does not stall.
      process.env.EVAL_SVC_TIMEOUT_MS = '1';
      const fastSvc = new EvalSvcProxyService();

      // nock delays the response by 50ms — longer than the 1ms timeout.
      nock(baseUrl).get('/slow').delay(50).reply(200, { ok: true });

      await expect(fastSvc.forward({ method: 'GET', path: '/slow' })).rejects.toBeInstanceOf(GatewayTimeoutException);
    });
  });
});
