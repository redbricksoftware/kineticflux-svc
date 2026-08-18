import { ConfigService } from '@nestjs/config';
import { BadGatewayException, HttpException, NotFoundException } from '@nestjs/common';
import { AxiosError, type AxiosInstance, type AxiosResponse } from 'axios';
import http from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { TokenSvcClientService } from './token-svc-client.service.js';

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
