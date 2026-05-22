/**
 * Unit tests for EvalSvcProxyService.
 *
 * - toHttp branches are tested by calling the private method directly, since the
 *   service uses `validateStatus: () => true` (all HTTP status codes resolve, not
 *   reject) and network-level errors are not easily reproduced with nock in a
 *   keep-alive agent context.
 * - forward/forwardStream happy paths use nock for HTTP interception.
 */
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import nock from 'nock';
import { AxiosError, AxiosResponse } from 'axios';
import { EvalSvcProxyService } from './eval-svc-proxy.service';

/** Build a minimal AxiosError for use in toHttp branch tests. */
function makeAxiosError(opts: { code?: string; status?: number; responseBody?: unknown }): AxiosError {
  const err = new AxiosError('test error', opts.code);
  if (opts.status !== undefined) {
    err.response = {
      status: opts.status,
      data: opts.responseBody ?? {},
      headers: {},
      config: err.config ?? ({} as any),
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
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  // ─── toHttp — private method branches ────────────────────────────────
  //
  // validateStatus: () => true means axios never rejects for HTTP errors.
  // toHttp only fires on connection-level errors. We test it directly via
  // (svc as any).toHttp(...) to cover all branches without network calls.

  describe('toHttp — ECONNABORTED (timeout)', () => {
    it('returns GatewayTimeoutException', () => {
      const result = (svc as any).toHttp(makeAxiosError({ code: 'ECONNABORTED' }), '/test');
      expect(result).toBeInstanceOf(GatewayTimeoutException);
    });
  });

  describe('toHttp — ETIMEDOUT (timeout)', () => {
    it('returns GatewayTimeoutException', () => {
      const result = (svc as any).toHttp(makeAxiosError({ code: 'ETIMEDOUT' }), '/test');
      expect(result).toBeInstanceOf(GatewayTimeoutException);
    });
  });

  describe('toHttp — AxiosError with response', () => {
    it('delegates to fromUpstream for 4xx', () => {
      const err = makeAxiosError({ status: 404, responseBody: { message: 'not found' } });
      const result = (svc as any).toHttp(err, '/resource');
      expect(result).toBeInstanceOf(NotFoundException);
    });

    it('delegates to fromUpstream for 5xx', () => {
      const err = makeAxiosError({ status: 500, responseBody: { message: 'boom' } });
      const result = (svc as any).toHttp(err, '/resource');
      expect(result).toBeInstanceOf(BadGatewayException);
    });
  });

  describe('toHttp — AxiosError without response (ECONNREFUSED)', () => {
    it('returns BadGatewayException', () => {
      const result = (svc as any).toHttp(makeAxiosError({ code: 'ECONNREFUSED' }), '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });
  });

  describe('toHttp — non-Axios errors', () => {
    it('returns BadGatewayException for a thrown string', () => {
      const result = (svc as any).toHttp('something went wrong', '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('returns BadGatewayException for a thrown plain object', () => {
      const result = (svc as any).toHttp({ weird: true }, '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('returns BadGatewayException for a thrown generic Error', () => {
      const result = (svc as any).toHttp(new Error('unexpected'), '/test');
      expect(result).toBeInstanceOf(BadGatewayException);
    });

    it('logs the original error for non-Axios throws', () => {
      const original = new Error('unexpected');
      const loggerError = jest.spyOn((svc as any).logger, 'error');
      (svc as any).toHttp(original, '/test');
      expect(loggerError).toHaveBeenCalledWith(original);
    });
  });

  // ─── fromUpstream — full status routing matrix ────────────────────────

  describe('fromUpstream status routing', () => {
    const cases: Array<[number, Function]> = [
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

        const result = (svc as any).fromUpstream(fakeResponse, '/path');
        expect(result).toBeInstanceOf(ExceptionClass);
      });
    }
  });

  // ─── forward — happy path via nock ───────────────────────────────────

  describe('forward', () => {
    it('sends Authorization Bearer and Cookie headers', async () => {
      nock(baseUrl)
        .get('/test-cases')
        .matchHeader('Authorization', `Bearer ${internalToken}`)
        .matchHeader('Cookie', 'kf_refresh=abc123')
        .reply(200, { items: [] });

      const result = await svc.forward({
        method: 'GET',
        path: '/test-cases',
        cookie: 'kf_refresh=abc123',
      });

      expect(result.status).toBe(200);
      expect(result.data).toEqual({ items: [] });
    });

    it('omits Cookie header when not provided', async () => {
      nock(baseUrl)
        .get('/health')
        .matchHeader('Authorization', `Bearer ${internalToken}`)
        .reply(200, { ok: true });

      const result = await svc.forward({ method: 'GET', path: '/health' });
      expect(result.data).toEqual({ ok: true });
    });

    it('passes body on POST and returns the response', async () => {
      nock(baseUrl)
        .post('/test-cases', { name: 'my test' })
        .matchHeader('Authorization', `Bearer ${internalToken}`)
        .reply(201, { id: 'tc-123' });

      const result = await svc.forward({
        method: 'POST',
        path: '/test-cases',
        body: { name: 'my test' },
      });

      expect(result.status).toBe(201);
      expect(result.data).toEqual({ id: 'tc-123' });
    });

    it('forwards query params', async () => {
      nock(baseUrl)
        .get('/test-cases')
        .query({ limit: '10' })
        .reply(200, []);

      const result = await svc.forward({
        method: 'GET',
        path: '/test-cases',
        params: { limit: '10' },
      });

      expect(result.status).toBe(200);
      expect(result.data).toEqual([]);
    });

    it('returns non-2xx status codes without throwing (validateStatus passthrough)', async () => {
      nock(baseUrl).get('/missing').reply(404, { message: 'not found' });

      // The service uses validateStatus: () => true so 4xx resolves, not rejects.
      const result = await svc.forward({ method: 'GET', path: '/missing' });
      expect(result.status).toBe(404);
    });
  });
});
