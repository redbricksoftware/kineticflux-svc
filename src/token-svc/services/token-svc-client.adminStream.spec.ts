import { ConfigService } from '@nestjs/config';
import { BadGatewayException, HttpException, NotFoundException } from '@nestjs/common';
import { AxiosError, type AxiosInstance, type AxiosResponse } from 'axios';
import http from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { CSV_STREAM_IDLE_TIMEOUT_MS, CSV_STREAM_MAX_DURATION_MS, TokenSvcClientService } from './token-svc-client.service.js';

/**
 * adminStream error-path tests (roulette 2026-08-11-admintokensv-1-1).
 *
 * adminStream requests `responseType: 'stream'` with a 2xx-only validateStatus,
 * so ANY non-2xx upstream reply arrives as an AxiosError whose `response.data`
 * is a live Readable (a real `http.IncomingMessage` on the wire). Before the
 * fix, `fromUpstream` spread that stream into the HttpException detail — an
 * object graph that is CIRCULAR (socket → _httpMessage → res → socket), so
 * GlobalExceptionFilter's `JSON.stringify(resp)` threw while formatting the log
 * line and its cycle-blind `redact()` walk could recurse without bound; the
 * error body was also never drained, pinning the keep-alive socket.
 *
 * The first group drives a REAL ephemeral node:http server so the failure is
 * exercised against a genuine IncomingMessage rather than a shaped double
 * (same technique as token-svc-client.forwardStripeWebhook.spec.ts).
 */
describe('TokenSvcClientService.adminStream — non-2xx upstream', () => {
  const adminKey = 'admin-test-key';

  function buildConfig(baseUrl: string): ConfigService {
    return {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '10000';
        return undefined;
      },
    } as unknown as ConfigService;
  }

  describe('against a real ephemeral node:http server', () => {
    let server: http.Server;
    let baseUrl: string;
    /** Per-request handler the individual tests install. */
    let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

    beforeAll(async () => {
      server = http.createServer((req, res) => handler(req, res));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    it('maps an upstream 404 to NotFoundException whose detail is a plain, JSON-serialisable object', async () => {
      handler = (_req, res) => {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'export_not_found', message: 'no such export' }));
      };
      const svc = new TokenSvcClientService(buildConfig(baseUrl));

      const err: unknown = await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv').then(
        () => null,
        (e: unknown) => e,
      );
      svc.onModuleDestroy();

      expect(err).toBeInstanceOf(NotFoundException);
      const detail = (err as HttpException).getResponse();
      // The whole point: the filter formats this with JSON.stringify. A live
      // IncomingMessage in here throws "Converting circular structure to JSON".
      expect(() => JSON.stringify(detail)).not.toThrow();
      // RES-SVC-14: `upstreamPath` no longer reaches the caller — the org-scoped
      // path (UUIDs and all) stays in the log line instead.
      expect(detail).toEqual({
        code: 'export_not_found',
        message: 'no such export',
        upstreamStatus: 404,
      });
      expect((err as HttpException).message).toBe('no such export');
    });

    it('does not leave a stream, socket, or other non-plain value anywhere in the detail', async () => {
      handler = (_req, res) => {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'conflict', message: 'export already running' }));
      };
      const svc = new TokenSvcClientService(buildConfig(baseUrl));

      const err = (await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv').catch((e: unknown) => e)) as HttpException;
      svc.onModuleDestroy();

      const detail = err.getResponse() as Record<string, unknown>;
      for (const value of Object.values(detail)) {
        expect(typeof value === 'object' && value !== null).toBe(false);
      }
    });

    it('strips the body on a 5xx (PATTERN-5XXSTRIP) and still returns a serialisable BadGateway detail', async () => {
      handler = (_req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'boom', stack: 'at /srv/token-svc/dist/x.js:1:1' }));
      };
      const svc = new TokenSvcClientService(buildConfig(baseUrl));

      const err = (await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv').catch((e: unknown) => e)) as HttpException;
      svc.onModuleDestroy();

      expect(err).toBeInstanceOf(BadGatewayException);
      expect(() => JSON.stringify(err.getResponse())).not.toThrow();
      // RES-SVC-14: `message` moved INSIDE the detail (Nest drops the
      // description when the first ctor arg is an object) and `upstreamPath`
      // came out. The stack — the thing PATTERN-5XXSTRIP exists for — is still
      // absent.
      expect(err.getResponse()).toEqual({ upstreamStatus: 500, message: 'boom' });
    });

    it('releases the keep-alive socket instead of pinning it on the unread error body', async () => {
      handler = (_req, res) => {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'export_not_found', message: 'no such export' }));
      };
      const svc = new TokenSvcClientService(buildConfig(baseUrl));
      const agent = (svc as unknown as { client: AxiosInstance }).client.defaults.httpAgent as http.Agent;

      await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv').catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));

      // `agent.sockets` holds sockets still assigned to an in-flight request. An
      // undrained response body keeps this one checked out forever; a drained
      // (or destroyed) one leaves nothing assigned.
      expect(Object.keys(agent.sockets)).toEqual([]);
      svc.onModuleDestroy();
    });

    it('still returns the live stream on a 2xx (the success path must NOT be drained)', async () => {
      const csv = 'id,cost\nrow1,100\n';
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.end(csv);
      };
      const svc = new TokenSvcClientService(buildConfig(baseUrl));

      const upstream = await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv');
      const chunks: Buffer[] = [];
      for await (const chunk of upstream.data) chunks.push(Buffer.from(chunk as Buffer));
      svc.onModuleDestroy();

      expect(Buffer.concat(chunks).toString('utf8')).toBe(csv);
      expect(upstream.headers['content-type']).toBe('text/csv; charset=utf-8');
    });
  });

  describe('with a directly-injected Readable error body', () => {
    /**
     * The real-server group above cannot observe the upstream stream object
     * itself (axios owns it), so these drive `client.request` directly with a
     * REAL `Readable` we hold a reference to — enough to assert the destroy and
     * the bounded read, and not enough to hide the spread bug (the value that
     * reaches `fromUpstream` is a genuine stream either way).
     */
    function svcWithRejection(stream: Readable, status: number): TokenSvcClientService {
      const svc = new TokenSvcClientService({
        get: (k: string) => (k === 'TOKEN_SVC_BASE_URL' ? 'http://token-svc.test' : k === 'TOKEN_SVC_ADMIN_KEY' ? 'k' : undefined),
      } as unknown as ConfigService);
      const err = new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_REQUEST);
      err.response = { status, statusText: '', headers: {}, config: {} as never, data: stream } as AxiosResponse;
      (svc as unknown as { client: AxiosInstance }).client.request = jest.fn().mockRejectedValue(err);
      return svc;
    }

    it('destroys the upstream error stream', async () => {
      const stream = Readable.from([Buffer.from(JSON.stringify({ code: 'x', message: 'gone' }))]);
      const svc = svcWithRejection(stream, 404);

      const err = (await svc.adminStream('/p').catch((e: unknown) => e)) as HttpException;

      expect(err).toBeInstanceOf(NotFoundException);
      expect(stream.destroyed).toBe(true);
      expect(err.getResponse()).toMatchObject({ code: 'x', message: 'gone', upstreamStatus: 404 });
    });

    it('aborts DURING the read instead of buffering an unbounded error body', async () => {
      let pushed = 0;
      const chunk = Buffer.alloc(64 * 1024, 0x61); // 64KiB of 'a'
      const stream = new Readable({
        read() {
          pushed += 1;
          // A stream that never ends: only an abort-during-read stops this.
          this.push(chunk);
        },
      });
      const svc = svcWithRejection(stream, 400);

      const err = (await svc.adminStream('/p').catch((e: unknown) => e)) as HttpException;

      expect(stream.destroyed).toBe(true);
      // Bounded: a handful of 64KiB reads at most, never the whole (endless) body.
      expect(pushed).toBeLessThan(8);
      const detail = err.getResponse() as Record<string, unknown>;
      expect(() => JSON.stringify(detail)).not.toThrow();
      expect(JSON.stringify(detail).length).toBeLessThan(32 * 1024);
    });

    it('falls back to a synthesized message when the error body is not JSON', async () => {
      const stream = Readable.from([Buffer.from('<html>gateway blew up</html>')]);
      const svc = svcWithRejection(stream, 502);

      const err = (await svc.adminStream('/p').catch((e: unknown) => e)) as HttpException;

      expect(err).toBeInstanceOf(BadGatewayException);
      expect(stream.destroyed).toBe(true);
      expect(() => JSON.stringify(err.getResponse())).not.toThrow();
    });

    it('does not hang when the error body never arrives (bounded drain deadline)', async () => {
      // Never pushes, never ends — the read can only finish on the deadline.
      const stream = new Readable({ read() {} });
      const svc = svcWithRejection(stream, 404);

      const err = (await svc.adminStream('/p').catch((e: unknown) => e)) as HttpException;

      expect(err).toBeInstanceOf(NotFoundException);
      expect(stream.destroyed).toBe(true);
      expect(() => JSON.stringify(err.getResponse())).not.toThrow();
    }, 15_000);
  });
});

/**
 * armCsvStreamWatchdogs tests (RES-SVC-14 socket-leak safety net — see the
 * doc comment on the private method and on CSV_STREAM_IDLE_TIMEOUT_MS /
 * CSV_STREAM_MAX_DURATION_MS in token-svc-client.service.ts).
 *
 * These drive the 2xx success path of `adminStream` — the only caller of
 * `armCsvStreamWatchdogs` — with a directly-mocked `client.request` (same
 * technique as the `svcWithRejection` helper above) so the watchdog runs for
 * real, and with a hand-built duck-typed stream double rather than a real
 * `node:stream.Readable`: `armCsvStreamWatchdogs` only ever calls
 * `.destroy()`, `.once('close', …)`, and (when present) `.setTimeout(ms, cb)`
 * on its argument, and the double lets every assertion be a plain mock-call
 * check instead of racing real EventEmitter/stream internals.
 *
 * The single MAX_DURATION timer goes through the global `setTimeout`, which
 * this suite replaces with a fully-controlled fake (capture the callback +
 * ms, and a spy-able `unref`) instead of `jest.useFakeTimers()` — that keeps
 * "was this exact timer unref'd / cleared" a direct mock assertion. The IDLE
 * timer is different: it is armed via the STREAM's OWN `.setTimeout(ms, cb)`
 * method (mirroring `http.IncomingMessage`, which arms its underlying
 * socket), never through the global timer, so it needs no timer fake at all
 * — just a spy on the stream double's `setTimeout` and a manual invoke of
 * the captured callback.
 */
describe('TokenSvcClientService.adminStream — CSV watchdog timers (RES-SVC-14)', () => {
  function buildConfig(): ConfigService {
    return {
      get: (k: string) => (k === 'TOKEN_SVC_BASE_URL' ? 'http://token-svc.test' : k === 'TOKEN_SVC_ADMIN_KEY' ? 'k' : undefined),
    } as unknown as ConfigService;
  }

  interface FakeStream {
    destroy: jest.Mock<void, [Error?]>;
    once: jest.Mock<void, [string, () => void]>;
    emit: (event: string) => void;
    setTimeout?: jest.Mock<unknown, [number, () => void]>;
  }

  /** `withIdleSetTimeout: false` mimics a plain Readable — no `.setTimeout`. */
  function fakeStream(withIdleSetTimeout: boolean): FakeStream {
    const listeners = new Map<string, Array<() => void>>();
    const stream: FakeStream = {
      destroy: jest.fn<void, [Error?]>(),
      once: jest.fn((event: string, cb: () => void) => {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
      }),
      emit: (event: string) => {
        for (const cb of listeners.get(event) ?? []) cb();
      },
    };
    if (withIdleSetTimeout) stream.setTimeout = jest.fn();
    return stream;
  }

  function svcWithStream(stream: FakeStream): TokenSvcClientService {
    const svc = new TokenSvcClientService(buildConfig());
    (svc as unknown as { client: AxiosInstance }).client.request = jest.fn().mockResolvedValue({
      status: 200,
      data: stream as unknown as Readable,
      headers: {},
    } as AxiosResponse<Readable>);
    return svc;
  }

  function warnSpyOn(svc: TokenSvcClientService): jest.SpyInstance {
    return jest.spyOn((svc as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
  }

  interface FakeTimer {
    cb: () => void;
    ms: number;
    unref: jest.Mock;
    cleared: boolean;
  }

  let timers: FakeTimer[];

  beforeEach(() => {
    timers = [];
    jest.spyOn(global, 'setTimeout').mockImplementation((cb: () => void, ms?: number) => {
      const timer: FakeTimer = { cb, ms: ms ?? 0, unref: jest.fn(), cleared: false };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    });
    jest.spyOn(global, 'clearTimeout').mockImplementation((t: unknown) => {
      const timer = timers.find((x) => x === t);
      if (timer) timer.cleared = true;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Real setTimeout/clearTimeout semantics: a cleared timer never fires. */
  function fireIfNotCleared(timer: FakeTimer): void {
    if (!timer.cleared) timer.cb();
  }

  function findMaxDurationTimer(): FakeTimer {
    const timer = timers.find((t) => t.ms === CSV_STREAM_MAX_DURATION_MS);
    if (!timer) throw new Error('max-duration timer was never armed');
    return timer;
  }

  it('destroys the stream with an error and logs a warning once the max duration elapses', async () => {
    const stream = fakeStream(false);
    const svc = svcWithStream(stream);
    const warnSpy = warnSpyOn(svc);

    await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv');
    findMaxDurationTimer().cb();

    expect(stream.destroy).toHaveBeenCalledTimes(1);
    const destroyArg = stream.destroy.mock.calls[0][0];
    expect(destroyArg).toBeInstanceOf(Error);
    expect((destroyArg as Error).message).toMatch(/maximum duration/i);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
  });

  it('unrefs the max-duration timer so a live stream cannot hold the event loop open', async () => {
    const stream = fakeStream(false);
    const svc = svcWithStream(stream);

    await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv');

    expect(findMaxDurationTimer().unref).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
  });

  it('clears the max-duration timer when the stream closes, so it never destroys after a clean finish', async () => {
    const stream = fakeStream(false);
    const svc = svcWithStream(stream);

    await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv');
    stream.emit('close');

    const maxDurationTimer = findMaxDurationTimer();
    expect(maxDurationTimer.cleared).toBe(true);

    // Mirrors real setTimeout/clearTimeout: firing a cleared timer is a no-op.
    fireIfNotCleared(maxDurationTimer);
    expect(stream.destroy).not.toHaveBeenCalled();

    svc.onModuleDestroy();
  });

  it('arms the idle-timeout watchdog on a stream that exposes setTimeout, and destroys on idle fire', async () => {
    const stream = fakeStream(true);
    const svc = svcWithStream(stream);
    const warnSpy = warnSpyOn(svc);

    await svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv');

    expect(stream.setTimeout).toHaveBeenCalledTimes(1);
    const [idleMs, idleCb] = (stream.setTimeout as jest.Mock).mock.calls[0] as [number, () => void];
    expect(idleMs).toBe(CSV_STREAM_IDLE_TIMEOUT_MS);

    idleCb();

    expect(stream.destroy).toHaveBeenCalledTimes(1);
    const destroyArg = stream.destroy.mock.calls[0][0];
    expect(destroyArg).toBeInstanceOf(Error);
    expect((destroyArg as Error).message).toMatch(/idle timeout/i);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
  });

  it('skips the idle-timeout arm without throwing on a stream with no setTimeout method, and still arms the max-duration timer', async () => {
    const stream = fakeStream(false);
    expect(stream.setTimeout).toBeUndefined();
    const svc = svcWithStream(stream);

    await expect(svc.adminStream('/v1/admin/organizations/org-1/exports/exp-1.csv')).resolves.toBeDefined();

    // The duck-type check must not throw, and the (unrelated) max-duration
    // timer must still be armed regardless of whether idle arming happened.
    expect(() => findMaxDurationTimer()).not.toThrow();

    svc.onModuleDestroy();
  });

  it('arms max-duration and idle watchdogs for adminPostStream and clears timer on end', async () => {
    const stream = fakeStream(true);
    const svc = svcWithStream(stream);
    const warnSpy = warnSpyOn(svc);

    await svc.adminPostStream('/v1/admin/ai/chat', { messages: [] });

    expect(stream.setTimeout).toHaveBeenCalledTimes(1);
    const maxDurationTimer = findMaxDurationTimer();
    expect(maxDurationTimer.ms).toBe(CSV_STREAM_MAX_DURATION_MS);
    expect(maxDurationTimer.unref).toHaveBeenCalledTimes(1);

    stream.emit('end');
    expect(maxDurationTimer.cleared).toBe(true);

    // Firing idle callback destroys the stream with a POST idle timeout error.
    const [, idleCb] = (stream.setTimeout as jest.Mock).mock.calls[0] as [number, () => void];
    idleCb();
    expect(stream.destroy).toHaveBeenCalledTimes(1);
    expect((stream.destroy.mock.calls[0][0] as Error).message).toMatch(/POST stream idle timeout/i);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    svc.onModuleDestroy();
  });
});
