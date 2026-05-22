/**
 * Unit tests for EvalSvcProxyController.
 *
 * Strategy: mock EvalSvcProxyService, inject fake Request/Response objects,
 * and assert routing decisions (SSE vs JSON), header stripping, and
 * that the PLATFORM_ADMIN permission decorator is applied.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Readable } from 'node:stream';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { EvalSvcProxyController } from './eval-svc-proxy.controller';
import { EvalSvcProxyService } from './eval-svc-proxy.service';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeReq(
  overrides: Partial<{
    method: string;
    path: string;
    query: Record<string, string>;
    body: unknown;
    on: jest.Mock;
    headers: Record<string, string>;
  }>,
): any {
  return {
    method: 'GET',
    path: '/admin/eval-svc/test-cases',
    query: {},
    body: undefined,
    headers: {},
    on: jest.fn(),
    ...overrides,
  };
}

function makeRes(): any {
  const res: any = {
    _headers: {} as Record<string, string>,
    _status: 0,
    _body: undefined as unknown,
    _ended: false,
    setHeader: jest.fn((key: string, val: string) => {
      res._headers[key] = val;
    }),
    flushHeaders: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
    writableEnded: false,
  };
  res.status.mockImplementation((code: number) => {
    res._status = code;
    return res;
  });
  return res;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('EvalSvcProxyController', () => {
  let controller: EvalSvcProxyController;
  let proxyService: jest.Mocked<EvalSvcProxyService>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [EvalSvcProxyController],
      providers: [
        {
          provide: EvalSvcProxyService,
          useValue: {
            forward: jest.fn(),
            forwardStream: jest.fn(),
          },
        },
        Reflector,
      ],
    }).compile();

    controller = module.get(EvalSvcProxyController);
    proxyService = module.get(EvalSvcProxyService);
  });

  // ─── Decorator presence ────────────────────────────────────────────────

  it('has PLATFORM_ADMIN on the controller class', () => {
    const reflector = new Reflector();
    const perms = Reflect.getMetadata(PERMISSIONS_KEY, EvalSvcProxyController);
    expect(perms).toContain(PermissionENUM.PLATFORM_ADMIN);
  });

  // ─── Prefix stripping ─────────────────────────────────────────────────

  it('strips /admin/eval-svc prefix before forwarding', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: { items: [] }, headers: { 'content-type': 'application/json' } });
    const req = makeReq({ path: '/admin/eval-svc/test-cases', query: { limit: '10' } });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forward).toHaveBeenCalledWith(expect.objectContaining({ path: '/test-cases', params: { limit: '10' } }));
  });

  it('strips a nested prefix correctly', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const req = makeReq({ path: '/admin/eval-svc/runs/abc-123' });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forward).toHaveBeenCalledWith(expect.objectContaining({ path: '/runs/abc-123' }));
  });

  // ─── JSON pass-through ─────────────────────────────────────────────────

  it('forwards POST body and returns JSON', async () => {
    const responseBody = { id: 'tc-1', name: 'smoke' };
    proxyService.forward.mockResolvedValue({ status: 201, data: responseBody, headers: { 'content-type': 'application/json' } });

    const req = makeReq({ method: 'POST', path: '/admin/eval-svc/test-cases', body: { name: 'smoke' } });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forward).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', body: { name: 'smoke' } }));
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(responseBody);
  });

  it('returns 204 with no body on DELETE', async () => {
    proxyService.forward.mockResolvedValue({ status: 204, data: null as unknown, headers: {} });

    const req = makeReq({ method: 'DELETE', path: '/admin/eval-svc/test-cases/tc-1' });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.end).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  // ─── SSE branch ───────────────────────────────────────────────────────

  it('uses forwardStream for /runs/:id/events paths', async () => {
    const fakeStream = new Readable({ read() {} });
    fakeStream.pipe = jest.fn();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream as any, headers: {} } as any);

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forwardStream).toHaveBeenCalledWith(expect.objectContaining({ path: '/runs/abc-123/events' }));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
    expect(fakeStream.pipe).toHaveBeenCalledWith(res);
  });

  it('does NOT use forwardStream for non-events paths', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const req = makeReq({ path: '/admin/eval-svc/runs/abc-123' });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forwardStream).not.toHaveBeenCalled();
    expect(proxyService.forward).toHaveBeenCalled();
  });

  it('SSE: emits error frame and ends response on non-2xx from upstream', async () => {
    proxyService.forwardStream.mockResolvedValue({ status: 503, data: new Readable({ read() {} }) as any, headers: {} } as any);

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"status":503'));
    expect(res.end).toHaveBeenCalled();
  });

  // ─── Cookie forwarding + Authorization contract ──────────────────────

  it('forwards the cookie header to the service but not the user Authorization header', async () => {
    // Per spec §9: the Cookie header is forwarded so eval-svc can resolve
    // runs.triggeredByUserId. The user's Authorization bearer is NOT forwarded —
    // the service attaches the internal token in internalHeaders() instead.
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });

    const req = makeReq({
      path: '/admin/eval-svc/test-cases',
      headers: {
        authorization: 'Bearer user-jwt-should-not-reach-eval-svc',
        cookie: 'kf_refresh=tok; kf_session=sess',
      },
    });
    const res = makeRes();

    await controller.proxyAll(req, res);

    const callArg = proxyService.forward.mock.calls[0][0];
    // Cookie is forwarded
    expect(callArg).toHaveProperty('cookie', 'kf_refresh=tok; kf_session=sess');
    // The controller does not pass Authorization — the service owns that
    expect(callArg).not.toHaveProperty('authorization');
    expect(callArg).not.toHaveProperty('headers');
  });
});
