import { ConfigService } from '@nestjs/config';
import nock from 'nock';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Wire-contract tests for TokenSvcClientService.forwardStripeWebhook — Flux
 * Credit Core Workstream C, Task 9.
 */
describe('TokenSvcClientService.forwardStripeWebhook', () => {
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

  describe('raw-byte fidelity (real ephemeral node:http server)', () => {
    // nock JSON.parses request bodies before handing them to a body-matcher
    // function when the content-type is application/json (verified against
    // node_modules/nock/lib/match_body.js) — a parse→re-stringify round trip
    // can never detect a byte/whitespace/key-order difference on the wire, so
    // it cannot prove byte-identity even with an adversarial payload. This
    // group instead sends the request over a REAL socket to a real HTTP
    // server and inspects the exact bytes that arrived.
    let server: http.Server;
    let baseUrl: string;

    beforeAll(async () => {
      // Real network I/O — this group intentionally does NOT run under nock's
      // disableNetConnect (that's scoped to the sibling describe below, and
      // Jest runs sibling describe blocks' hooks in file order within one
      // file, so by the time that group's beforeAll runs, net connect is
      // re-enabled here already).
      nock.enableNetConnect();
      server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          (server as unknown as { lastRequest: { body: Buffer; headers: http.IncomingHttpHeaders } }).lastRequest = { body: Buffer.concat(chunks), headers: req.headers };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ received: true, handled: true }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    it('sends the raw bytes byte-for-byte over a real socket, and forwards stripe-signature + X-Admin-Key verbatim', async () => {
      const svc = new TokenSvcClientService(buildConfig(baseUrl));
      // Whitespace + key order + unicode chosen so JSON.stringify(JSON.parse(raw))
      // would NOT reproduce the same bytes — this is the case that would break
      // Stripe's HMAC if anything on the path re-encoded instead of forwarding
      // verbatim.
      const rawText = '{ "type": "checkout.session.completed",   "id": "evt_café_1" }';
      const rawBody = Buffer.from(rawText, 'utf8');
      const signature = 't=1700000000,v1=deadbeef';

      const res = await svc.forwardStripeWebhook(rawBody, signature);
      // Destroy the keep-alive agent before the server tries to close, or
      // server.close() hangs waiting for the idle connection to end.
      svc.onModuleDestroy();

      expect(res).toEqual({ received: true, handled: true });
      const received = (server as unknown as { lastRequest: { body: Buffer; headers: http.IncomingHttpHeaders } }).lastRequest;
      expect(received).toBeDefined();
      expect(Buffer.compare(received.body, rawBody)).toBe(0);
      expect(received.headers['stripe-signature']).toBe(signature);
      expect(received.headers['x-admin-key']).toBe(adminKey);
    });
  });

  describe('status-code mapping (nock)', () => {
    const baseUrl = 'http://token-svc.test';
    let svc: TokenSvcClientService;

    beforeAll(() => nock.disableNetConnect());
    afterAll(() => {
      nock.enableNetConnect();
      nock.cleanAll();
    });
    beforeEach(() => {
      svc = new TokenSvcClientService(buildConfig(baseUrl));
    });
    afterEach(() => nock.cleanAll());

    const rawBody = Buffer.from('{"id":"evt_1"}');
    const signature = 't=1700000000,v1=deadbeef';

    it('propagates a token-svc 4xx as the matching HttpException (edge does not swallow verification failures)', async () => {
      nock(baseUrl).post('/v1/admin/billing/stripe/webhook').reply(400, { code: 'invalid_signature', message: 'signature verification failed' });

      await expect(svc.forwardStripeWebhook(rawBody, 'bad-sig')).rejects.toMatchObject({ status: 400 });
    });

    it('propagates a token-svc 5xx as a BadGatewayException (Stripe will retry on the resulting non-2xx)', async () => {
      nock(baseUrl).post('/v1/admin/billing/stripe/webhook').reply(500, { message: 'internal error' });

      await expect(svc.forwardStripeWebhook(rawBody, signature)).rejects.toMatchObject({ status: 502 });
    });
  });
});
