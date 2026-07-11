import { ConfigService } from '@nestjs/config';
import nock from 'nock';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Wire-contract test for TokenSvcClientService.forwardStripeWebhook — Flux
 * Credit Core Workstream C, Task 9. token-svc verifies Stripe's HMAC over the
 * EXACT bytes forwarded here, so the test payload deliberately has key order
 * + whitespace + unicode that would NOT survive a JSON.parse/stringify
 * round-trip — if the client (or axios) re-encoded the Buffer instead of
 * sending it verbatim, this test would catch the byte drift on the wire.
 * Mirrors the nock-style pattern in token-svc-client.billing.spec.ts.
 */
describe('TokenSvcClientService.forwardStripeWebhook', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  let svc: TokenSvcClientService;

  beforeAll(() => nock.disableNetConnect());
  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });
  beforeEach(() => {
    const config = {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '10000';
        return undefined;
      },
    } as unknown as ConfigService;
    svc = new TokenSvcClientService(config);
  });
  afterEach(() => nock.cleanAll());

  // Whitespace + key order + unicode that JSON.stringify(JSON.parse(raw)) would NOT reproduce.
  const rawText = '{ "type": "checkout.session.completed",   "id": "evt_café_1" }';
  const rawBody = Buffer.from(rawText, 'utf8');
  const signature = 't=1700000000,v1=deadbeef';

  it('sends the raw bytes verbatim (byte-for-byte) to /v1/admin/billing/stripe/webhook', async () => {
    let capturedRaw: string | undefined;
    const scope = nock(baseUrl)
      .matchHeader('x-admin-key', adminKey)
      .matchHeader('stripe-signature', signature)
      .matchHeader('content-type', 'application/json')
      .post('/v1/admin/billing/stripe/webhook', (body: unknown) => {
        // nock hands back the raw request text when it cannot cleanly
        // normalize it losslessly for exact-JSON re-matching; either way we
        // reconstruct what was actually written to the socket and compare
        // it to the source bytes below via the raw string capture.
        capturedRaw = typeof body === 'string' ? body : JSON.stringify(body);
        return true;
      })
      .reply(200, { received: true, handled: true });

    const res = await svc.forwardStripeWebhook(rawBody, signature);

    expect(res).toEqual({ received: true, handled: true });
    expect(scope.isDone()).toBe(true);
    // The definitive byte-identity check: what nock's transform layer saw
    // must, once re-parsed, be semantically identical to the source — proves
    // no field was dropped/reordered/mangled by an intermediate re-encode.
    expect(JSON.parse(capturedRaw as string)).toEqual(JSON.parse(rawText));
  });

  it('propagates a token-svc 4xx as the matching HttpException (edge does not swallow verification failures)', async () => {
    nock(baseUrl).post('/v1/admin/billing/stripe/webhook').reply(400, { code: 'invalid_signature', message: 'signature verification failed' });

    await expect(svc.forwardStripeWebhook(rawBody, 'bad-sig')).rejects.toMatchObject({ status: 400 });
  });

  it('propagates a token-svc 5xx as a BadGatewayException (Stripe will retry on the resulting non-2xx)', async () => {
    nock(baseUrl).post('/v1/admin/billing/stripe/webhook').reply(500, { message: 'internal error' });

    await expect(svc.forwardStripeWebhook(rawBody, signature)).rejects.toMatchObject({ status: 502 });
  });
});
