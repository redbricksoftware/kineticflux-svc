/**
 * Unit tests for EvalSvcProxyController.
 *
 * Strategy: mock EvalSvcProxyService, inject fake Request/Response objects,
 * and assert routing decisions (SSE vs JSON), header stripping, SSE cap/timeout,
 * L2 audit logging, and that the PLATFORM_ADMIN permission decorator is applied.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadGatewayException, Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator.js';
import { EvalSvcProxyController } from './eval-svc-proxy.controller.js';
import { EvalSvcProxyService } from './eval-svc-proxy.service.js';
import { EVAL_SVC_REDIS_CLIENT } from './eval-svc.constants.js';

// ASMISC-6: stateful in-memory stand-in for the distributed SSE counter. INCR/
// DECR mutate a single integer (the global key) so the counter-behaviour tests
// assert against `fakeRedis.value` exactly as they used to read the per-process
// field. expire() is a no-op (TTL is a real-Redis self-heal, not unit-tested).
function makeFakeRedis() {
  const state = { value: 0 };
  return {
    state,
    incr: jest.fn((): Promise<number> => Promise.resolve((state.value += 1))),
    decr: jest.fn((): Promise<number> => Promise.resolve((state.value -= 1))),
    expire: jest.fn().mockResolvedValue(1),
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// The proxy controller only reads a handful of fields off the Express Request /
// Response; build minimal stubs and widen once to the real DI type rather than
// stubbing the full Express surface.
type ReqOverrides = Partial<{
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  on: jest.Mock;
  headers: Record<string, string>;
  user: { sub: string };
}>;

function makeReq(overrides: ReqOverrides): Request {
  return {
    method: 'GET',
    path: '/admin/eval-svc/test-cases',
    query: {},
    body: undefined,
    headers: {},
    on: jest.fn(),
    user: { sub: 'user-123' },
    ...overrides,
  } as unknown as Request;
}

// Captured stub state alongside the Response: assertions read `_status` etc.,
// while the value is also injectable as a real `Response`.
interface ResStub {
  _headers: Record<string, string>;
  _status: number;
  _body: unknown;
  _ended: boolean;
  setHeader: jest.Mock;
  flushHeaders: jest.Mock;
  status: jest.Mock;
  json: jest.Mock;
  write: jest.Mock;
  end: jest.Mock;
  destroy: jest.Mock;
  writableEnded: boolean;
  on: jest.Mock;
  /** What Node does when the client leaves. */
  _close: () => void;
}

function makeRes(): Response & ResStub {
  const onClose: Array<() => void> = [];
  const res: ResStub = {
    _headers: {},
    _status: 0,
    _body: undefined,
    _ended: false,
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    status: jest.fn(),
    json: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
    destroy: jest.fn(),
    writableEnded: false,
    on: jest.fn((event: string, cb: () => void) => {
      if (event === 'close') onClose.push(cb);
    }),
    _close: () => onClose.forEach((cb) => cb()),
  };
  res.setHeader.mockImplementation((key: string, val: string) => {
    res._headers[key] = val;
  });
  res.status.mockImplementation((code: number) => {
    res._status = code;
    return res;
  });
  return res as unknown as Response & ResStub;
}

function makeFakeStream(): Readable & { pipe: jest.Mock } {
  const stream = new Readable({ read() {} }) as Readable & { pipe: jest.Mock };
  stream.pipe = jest.fn();
  return stream;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('EvalSvcProxyController', () => {
  let controller: EvalSvcProxyController;
  // `forward`/`forwardStream` exposed as plain jest.Mock handles so
  // `expect(proxyService.forward)` does not trip unbound-method.
  let proxyService: EvalSvcProxyService & { forward: jest.Mock; forwardStream: jest.Mock };
  let fakeRedis: ReturnType<typeof makeFakeRedis>;

  beforeEach(async () => {
    // Use small env values so tests run quickly.
    process.env.EVAL_SVC_SSE_MAX_CONNECTIONS = '3';
    process.env.EVAL_SVC_SSE_MAX_DURATION_MS = '60000';
    process.env.EVAL_INTERNAL_TOKEN = 'tok';

    fakeRedis = makeFakeRedis();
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
        { provide: EVAL_SVC_REDIS_CLIENT, useValue: fakeRedis },
        Reflector,
      ],
    }).compile();

    controller = module.get(EvalSvcProxyController);
    proxyService = module.get<EvalSvcProxyService & { forward: jest.Mock; forwardStream: jest.Mock }>(EvalSvcProxyService);
  });

  afterEach(() => {
    delete process.env.EVAL_SVC_SSE_MAX_CONNECTIONS;
    delete process.env.EVAL_SVC_SSE_MAX_DURATION_MS;
    delete process.env.EVAL_INTERNAL_TOKEN;
    jest.useRealTimers();
  });

  // ─── Decorator presence ────────────────────────────────────────────────

  it('has PLATFORM_ADMIN on the controller class', () => {
    const perms = Reflect.getMetadata(PERMISSIONS_KEY, EvalSvcProxyController) as PermissionENUM[];
    expect(perms).toContain(PermissionENUM.PLATFORM_ADMIN);
  });

  // ─── G4: /internal/* must never be proxied ────────────────────────────

  it.each(['/admin/eval-svc/internal', '/admin/eval-svc/internal/anything', '/admin/eval-svc/internal/runs/abc/resolve-secrets', '/admin/eval-svc/INTERNAL/mcp/1', '/admin/eval-svc/%49nternal/mcp/1', '/admin/eval-svc/Internal'])(
    'refuses to proxy %s to eval-svc (403, no downstream call)',
    async (path) => {
      const req = makeReq({ method: 'GET', path });
      const res = makeRes();

      await expect(controller.proxyAll(req, res)).rejects.toMatchObject({ status: 403 });

      expect(proxyService.forward).not.toHaveBeenCalled();
      expect(proxyService.forwardStream).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/admin/eval-svc/%69nternal/secrets', 'encoded first char (%69 = i)'],
    ['/admin/eval-svc/%69%6e%74%65%72%6e%61%6c', 'fully encoded "internal"'],
    ['/admin/eval-svc/%2Finternal', 'encoded leading slash (%2F) — was bypass vector before normalize'],
    ['/admin/eval-svc/%2Finternal%2Fanything', 'encoded slashes around segment'],
    ['/admin/eval-svc/..%2F..%2Finternal', 'dot-segment traversal + encoded slash'],
    ['/admin/eval-svc/%2569nternal/secrets', 'double-encoded %2569nternal bypass'],
    ['/admin/eval-svc/%252e%252e/internal/secrets', 'double-encoded traversal bypass'],
  ])('refuses percent-encoded /internal path: %s (%s)', async (path) => {
    // G4 fix: posix.normalize(decodeURIComponent(stripped)) collapses encoded chars
    // AND encoded slashes/dot-segments before the /internal check.
    const req = makeReq({ method: 'GET', path });
    const res = makeRes();
    await expect(controller.proxyAll(req, res)).rejects.toMatchObject({ status: 403 });
    expect(proxyService.forward).not.toHaveBeenCalled();
    expect(proxyService.forwardStream).not.toHaveBeenCalled();
  });

  it('throws BadRequestException (400) on malformed percent-encoding — not 500', async () => {
    // Fix #3: decodeURIComponent throws URIError on /%ZZ — catch and return 400.
    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/%ZZ/test-cases' });
    const res = makeRes();
    await expect(controller.proxyAll(req, res)).rejects.toMatchObject({ status: 400 });
    expect(proxyService.forward).not.toHaveBeenCalled();
  });

  it('throws BadRequestException on a bare invalid percent sequence', async () => {
    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/test/%' });
    const res = makeRes();
    await expect(controller.proxyAll(req, res)).rejects.toMatchObject({ status: 400 });
  });

  it('forwards normalizedPath (never raw protocol-relative //host) and rejects control chars / bad SSE methods', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const protoReq = makeReq({ method: 'GET', path: '/admin/eval-svc//attacker.example/hook' });
    await controller.proxyAll(protoReq, makeRes());
    expect(proxyService.forward).toHaveBeenCalledWith(expect.objectContaining({ path: '/attacker.example/hook' }));

    await expect(controller.proxyAll(makeReq({ method: 'GET', path: '/admin/eval-svc/a%0ab' }), makeRes())).rejects.toMatchObject({ status: 400 });
    await expect(controller.proxyAll(makeReq({ method: 'GET', path: '/admin/eval-svc/a\\b' }), makeRes())).rejects.toMatchObject({ status: 400 });
    await expect(controller.proxyAll(makeReq({ method: 'DELETE', path: '/admin/eval-svc/runs/abc-123/events' }), makeRes())).rejects.toMatchObject({ status: 405 });
    expect(proxyService.forwardStream).not.toHaveBeenCalled();
  });

  it('still proxies a path that merely contains the substring "internal" elsewhere', async () => {
    // Guard must be anchored to the stripped path prefix, not a naive includes().
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/test-cases/internal-mapping' });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(proxyService.forward).toHaveBeenCalledWith(expect.objectContaining({ path: '/test-cases/internal-mapping' }));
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

  // ─── L2: audit log on mutating requests ──────────────────────────────

  it('logs an audit line on POST', async () => {
    proxyService.forward.mockResolvedValue({ status: 201, data: {}, headers: {} });
    const logSpy = jest.spyOn((controller as unknown as { logger: Logger }).logger, 'log');

    const req = makeReq({ method: 'POST', path: '/admin/eval-svc/test-cases', user: { sub: 'admin-u1' } });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(logSpy).toHaveBeenCalledWith('eval-svc proxy', expect.objectContaining({ method: 'POST', userId: 'admin-u1' }));
  });

  it('logs an audit line on PATCH', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const logSpy = jest.spyOn((controller as unknown as { logger: Logger }).logger, 'log');

    const req = makeReq({ method: 'PATCH', path: '/admin/eval-svc/test-cases/tc-1', user: { sub: 'admin-u2' } });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(logSpy).toHaveBeenCalledWith('eval-svc proxy', expect.objectContaining({ method: 'PATCH' }));
  });

  it('does NOT log an audit line on GET', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });
    const logSpy = jest.spyOn((controller as unknown as { logger: Logger }).logger, 'log');

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/test-cases' });
    const res = makeRes();

    await controller.proxyAll(req, res);

    expect(logSpy).not.toHaveBeenCalledWith('eval-svc proxy', expect.anything());
  });

  // ─── SSE branch ───────────────────────────────────────────────────────

  it('uses forwardStream for /runs/:id/events paths', async () => {
    const fakeStream = makeFakeStream();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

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

  // ─── RES-SVC-14: SSE stream hardening ─────────────────────────────────

  /**
   * The bug this closes: flushing `200 text/event-stream` BEFORE the connect
   * meant a connect failure threw BadGatewayException onto an already-committed
   * response. The global filter then hit ERR_HTTP_HEADERS_SENT trying to write
   * a 502, the browser saw an empty 200 stream, and EventSource — which treats
   * a closed stream as transient — hammered a dead service.
   */
  it('does NOT commit SSE headers when the upstream connect fails, so the 502 can actually be written', async () => {
    proxyService.forwardStream.mockRejectedValue(new BadGatewayException({ message: 'eval-svc is unreachable' }, 'eval-svc unreachable'));

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();

    await expect(controller.proxyAll(req, res)).rejects.toMatchObject({ status: 502 });

    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.setHeader).not.toHaveBeenCalledWith('Content-Type', 'text/event-stream');
  });

  it('commits the SSE headers only AFTER the upstream connect resolves', async () => {
    const order: string[] = [];
    const fakeStream = makeFakeStream();
    proxyService.forwardStream.mockImplementation(async () => {
      order.push('connect');
      await Promise.resolve();
      return { status: 200, data: fakeStream, headers: {} };
    });

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();
    res.flushHeaders.mockImplementation(() => {
      order.push('flushHeaders');
    });

    await controller.proxyAll(req, res);

    expect(order).toEqual(['connect', 'flushHeaders']);
  });

  /**
   * A quiet eval run emits nothing for minutes; any intermediary with a 60s
   * idle timeout cuts the connection, and the browser's retry turns that into a
   * reconnect loop rather than a visible error.
   */
  it('writes an SSE comment heartbeat while the stream is open, and stops on cleanup', async () => {
    jest.useFakeTimers();
    const fakeStream = makeFakeStream();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

    const req = makeReq({
      method: 'GET',
      path: '/admin/eval-svc/runs/abc-123/events',
    });
    const res = makeRes();

    await controller.proxyAll(req, res);

    jest.advanceTimersByTime(60_000);
    const pings = (res.write.mock.calls as unknown[][]).filter((c) => c[0] === ': ping\n\n');
    expect(pings.length).toBeGreaterThanOrEqual(2);

    // Client disconnects — the interval must be cleared, not left ticking.
    const before = res.write.mock.calls.length;
    res._close();
    jest.advanceTimersByTime(120_000);
    expect(res.write.mock.calls.length).toBe(before);
  });

  // An error frame and an end were taken for the end of the run (svc-050-03).
  it('breaks the response off, and does not end it, when the upstream stream dies', async () => {
    const fakeStream = makeFakeStream();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();

    await controller.proxyAll(req, res);
    fakeStream.emit('error', new Error('upstream socket reset'));

    expect(res.destroy).toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  // ─── M2: SSE connection cap ───────────────────────────────────────────

  it('returns 429 when SSE connection cap is exceeded', async () => {
    // Cap is 3 (set via env in beforeEach). Exhaust it with successful SSE
    // connections that stay open (stream never ends in this test).
    const openStreams: Readable[] = [];
    proxyService.forwardStream.mockImplementation(() => {
      const fakeStream = makeFakeStream();
      openStreams.push(fakeStream);
      return Promise.resolve({ status: 200, data: fakeStream, headers: {} });
    });

    const makeSSEReq = () => makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });

    // Open 3 connections (up to cap).
    for (let i = 0; i < 3; i++) {
      await controller.proxyAll(makeSSEReq(), makeRes());
    }

    // 4th connection should be rejected.
    const blockedRes = makeRes();
    await controller.proxyAll(makeSSEReq(), blockedRes);

    expect(blockedRes._status).toBe(429);
    const jsonArg = (blockedRes.json.mock.calls[0] as unknown[] | undefined)?.[0] as { message?: string };
    expect(jsonArg.message).toContain('limit');
    // ASMISC-6: the cap is enforced against the DISTRIBUTED Redis counter, and
    // the rejected 4th claim is released back (DECR) so the value settles at 3.
    expect(fakeRedis.incr).toHaveBeenCalledTimes(4);
    expect(fakeRedis.state.value).toBe(3);
  });

  it('ASMISC-6: enforces the cap against a pre-seeded distributed counter (cross-replica)', async () => {
    // Simulate OTHER replicas already holding 3 connections — this replica has
    // opened none locally, yet the very first SSE must 429 because the counter
    // is shared. (Pre-ASMISC-6 per-process counter would have allowed it.)
    fakeRedis.state.value = 3;
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: makeFakeStream(), headers: {} });

    const res = makeRes();
    await controller.proxyAll(makeReq({ method: 'GET', path: '/admin/eval-svc/runs/x/events', on: jest.fn() }), res);

    expect(res._status).toBe(429);
    // Claimed (INCR→4) then released (DECR→3) — no net change, no upstream call.
    expect(fakeRedis.state.value).toBe(3);
    expect(proxyService.forwardStream).not.toHaveBeenCalled();
  });

  it('ASMISC-6: fails OPEN when the Redis counter errors (does not block admin)', async () => {
    fakeRedis.incr.mockRejectedValueOnce(new Error('redis down'));
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: makeFakeStream(), headers: {} });

    const res = makeRes();
    await controller.proxyAll(makeReq({ method: 'GET', path: '/admin/eval-svc/runs/x/events', on: jest.fn() }), res);

    // No 429 — the stream proceeded despite the counter backend hiccup.
    expect(res._status).not.toBe(429);
    expect(proxyService.forwardStream).toHaveBeenCalled();
  });

  // ─── M2: SSE max-duration timer ──────────────────────────────────────

  it('destroys the stream and ends the response after max duration', async () => {
    jest.useFakeTimers();

    const fakeStream = new Readable({ read() {} }) as Readable & { pipe: jest.Mock; destroy: jest.Mock };
    fakeStream.pipe = jest.fn();
    fakeStream.destroy = jest.fn();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

    const req = makeReq({ method: 'GET', path: '/admin/eval-svc/runs/abc-123/events', on: jest.fn() });
    const res = makeRes();

    await controller.proxyAll(req, res);

    // Timer has not fired yet.
    expect(fakeStream.destroy).not.toHaveBeenCalled();

    // Advance past EVAL_SVC_SSE_MAX_DURATION_MS (60000ms in this test).
    jest.advanceTimersByTime(60001);

    expect(fakeStream.destroy).toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
  });

  // ─── HIGH 1: SSE counter idempotency (double-decrement + throw-leak) ────

  it('counter returns to 0 after a successful stream.end — no underflow from multiple event paths', async () => {
    // A successful SSE: forwardStream resolves, stream ends naturally.
    // stream.on('end') fires, then res.on('close') also fires (normal Node behaviour).
    // Counter must NOT go negative — exactly one decrement must occur.
    const fakeStream = new Readable({ read() {} }) as Readable & {
      pipe: jest.Mock;
      destroy: jest.Mock;
    };
    fakeStream.pipe = jest.fn();
    fakeStream.destroy = jest.fn();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

    // Capture all registered listeners so we can fire them manually.
    const streamHandlers: Record<string, (err?: Error) => void> = {};
    const req = makeReq({
      method: 'GET',
      path: '/admin/eval-svc/runs/abc-123/events',
    });
    // Override fakeStream.on so we can fire listeners.
    jest.spyOn(fakeStream, 'on').mockImplementation((event: string | symbol, cb: (...args: unknown[]) => void) => {
      // Record the handler so the test can fire it manually; return the stream
      // itself (what EventEmitter.on returns) so call sites stay chainable.
      if (typeof event === 'string') streamHandlers[event] = cb;
      return fakeStream;
    });

    const res = makeRes();

    await controller.proxyAll(req, res);

    // Counter is now 1 (one distributed INCR).
    expect(fakeRedis.state.value).toBe(1);

    // Fire stream.on('end') — normal stream completion.
    streamHandlers['end']?.();
    await Promise.resolve(); // let the fire-and-forget releaseSlot settle
    // Counter must drop to 0, not below.
    expect(fakeRedis.state.value).toBe(0);

    // Fire res.on('close') — client disconnect arriving shortly after.
    // With the idempotency guard, this must NOT decrement again.
    res._close();
    await Promise.resolve();
    expect(fakeRedis.state.value).toBe(0);
  });

  it('counter returns to 0 after stream.error fires followed by res.close — no underflow', async () => {
    const fakeStream = new Readable({ read() {} }) as Readable & {
      pipe: jest.Mock;
      destroy: jest.Mock;
    };
    fakeStream.pipe = jest.fn();
    fakeStream.destroy = jest.fn();
    proxyService.forwardStream.mockResolvedValue({ status: 200, data: fakeStream, headers: {} });

    const streamHandlers: Record<string, (err?: Error) => void> = {};
    const req = makeReq({
      method: 'GET',
      path: '/admin/eval-svc/runs/abc-123/events',
    });
    jest.spyOn(fakeStream, 'on').mockImplementation((event: string | symbol, cb: (...args: unknown[]) => void) => {
      // Record the handler so the test can fire it manually; return the stream
      // itself (what EventEmitter.on returns) so call sites stay chainable.
      if (typeof event === 'string') streamHandlers[event] = cb;
      return fakeStream;
    });

    const res = makeRes();
    await controller.proxyAll(req, res);

    expect(fakeRedis.state.value).toBe(1);

    // Simulate upstream stream error (e.g., eval-svc restarts mid-stream).
    streamHandlers['error']?.(new Error('upstream reset'));
    await Promise.resolve();
    expect(fakeRedis.state.value).toBe(0);

    // res.close fires shortly after stream.error — must be idempotent.
    res._close();
    await Promise.resolve();
    expect(fakeRedis.state.value).toBe(0);
  });

  it('counter returns to prior value when forwardStream throws (no leak)', async () => {
    // Simulate eval-svc being unreachable: forwardStream throws BEFORE the
    // success path can set up cleanup. Counter must NOT stay at 1.
    proxyService.forwardStream.mockRejectedValue(new Error('ECONNREFUSED'));

    const req = makeReq({
      method: 'GET',
      path: '/admin/eval-svc/runs/abc-123/events',
      on: jest.fn(),
    });
    const res = makeRes();

    expect(fakeRedis.state.value).toBe(0);

    // proxyAll propagates the error.
    await expect(controller.proxyAll(req, res)).rejects.toThrow('ECONNREFUSED');

    // Counter must NOT have leaked — back to 0 (INCR then releaseSlot DECR).
    expect(fakeRedis.state.value).toBe(0);
  });

  // ─── Identity forwarding + Authorization contract (ASMISC-18) ─────────

  it('forwards X-Kf-User-Id (from the validated JWT) and NOT the raw Cookie jar', async () => {
    proxyService.forward.mockResolvedValue({ status: 200, data: {}, headers: {} });

    const req = makeReq({
      path: '/admin/eval-svc/test-cases',
      user: { sub: 'user-123' },
      headers: {
        authorization: 'Bearer user-jwt-should-not-reach-eval-svc',
        cookie: 'kf_refresh=tok; kf_session=sess',
      },
    });
    const res = makeRes();

    await controller.proxyAll(req, res);

    const forwardArg = (proxyService.forward.mock.calls[0] as unknown[] | undefined)?.[0] as Record<string, unknown>;
    // Identity is forwarded as the validated user id, not the browser cookie jar.
    expect(forwardArg).toHaveProperty('userId', 'user-123');
    expect(forwardArg).not.toHaveProperty('cookie');
    expect(forwardArg).not.toHaveProperty('authorization');
    expect(forwardArg).not.toHaveProperty('headers');
  });
});
