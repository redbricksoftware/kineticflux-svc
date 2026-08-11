import type { Server } from 'node:http';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { WebhooksController } from './webhooks.controller.js';
import { WebhookIngressService } from '../services/webhookIngress.service.js';
import { WebhookRateLimitGuard } from '../guards/webhook-rate-limit.guard.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const CHALLENGE = '1158201444';

/**
 * The GET verification arm's HTTP response shaping — real Express, not a direct
 * handler call.
 *
 * What is being proven here cannot be seen from the service spec: Meta compares
 * the raw RESPONSE BYTES to the nonce it sent, so the exact body, the exact
 * media type, and the absence of any Nest serialization are the contract. A
 * direct `controller.verify(...)` call would assert against a fake `res` and
 * prove none of it.
 *
 * Its own file rather than an addition to `webhooks.controller.spec.ts` because
 * three workers are editing the sibling suite this wave.
 *
 * The ingress SERVICE is mocked: what it decides is covered exhaustively in
 * `webhookIngress.verify.spec.ts`.
 */
describe('WebhooksController — GET verification response shaping', () => {
  let app: INestApplication;
  let ingress: { ingress: jest.Mock; verify: jest.Mock };

  beforeEach(async () => {
    ingress = { ingress: jest.fn(), verify: jest.fn() };
    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [{ provide: WebhookIngressService, useValue: ingress }],
    })
      .overrideGuard(WebhookRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  /** `getHttpServer()` is typed `any`; keep the widening in one place (same as the sibling suite). */
  const server = (): Server => app.getHttpServer() as Server;

  function get(query: string) {
    return request(server()).get(`/webhooks/${FLOW_ID}/${TRIGGER_ID}${query}`);
  }

  it('returns the challenge as a bare text/plain body', async () => {
    ingress.verify.mockResolvedValue({ verification: { status: 200, body: CHALLENGE, contentType: 'text/plain; charset=utf-8' } });

    const res = await get(`?hub.mode=subscribe&hub.verify_token=tok-12345678&hub.challenge=${CHALLENGE}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    // The exact bytes, with no JSON quoting and no trailing whitespace — this
    // is what Meta's verifier compares.
    expect(res.text).toBe(CHALLENGE);
    expect(res.text).not.toContain('"');
  });

  // Express infers `text/html` for a returned string. Combined with the global
  // helmet `nosniff`, `text/plain` is what keeps attacker-influenced echoed
  // bytes non-renderable in a browser.
  it('never answers text/html', async () => {
    ingress.verify.mockResolvedValue({ verification: { status: 200, body: CHALLENGE, contentType: 'text/plain; charset=utf-8' } });
    const res = await get(`?hub.mode=subscribe&hub.verify_token=tok-12345678&hub.challenge=${CHALLENGE}`);
    expect(res.headers['content-type']).not.toContain('text/html');
  });

  it('forwards the dotted query keys verbatim to the service', async () => {
    ingress.verify.mockResolvedValue({ verification: { status: 200, body: CHALLENGE, contentType: 'text/plain; charset=utf-8' } });
    await get(`?hub.mode=subscribe&hub.verify_token=tok-12345678&hub.challenge=${CHALLENGE}`);

    expect(ingress.verify).toHaveBeenCalledWith(
      expect.objectContaining({
        flowId: FLOW_ID,
        triggerId: TRIGGER_ID,
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'tok-12345678', 'hub.challenge': CHALLENGE },
      }),
    );
  });

  // Express turns `?a=1&a=2` into an array and `?a[b]=1` into an object. A
  // responder doing a constant-time token compare must never be handed either.
  it('drops repeated and nested query params rather than forwarding non-strings', async () => {
    ingress.verify.mockResolvedValue({ verification: { status: 200, body: CHALLENGE, contentType: 'text/plain; charset=utf-8' } });
    await get(`?hub.mode=subscribe&hub.mode=unsubscribe&hub.challenge[x]=1&hub.verify_token=tok-12345678`);

    const [firstCall] = ingress.verify.mock.calls as Array<[{ query: Record<string, unknown> }]>;
    const forwarded = firstCall[0].query;
    for (const value of Object.values(forwarded)) {
      expect(typeof value).toBe('string');
    }
    expect(forwarded['hub.challenge']).toBeUndefined();
  });

  it('propagates the service rejection as a 401 with no body leakage', async () => {
    ingress.verify.mockRejectedValue(new UnauthorizedException({ error: 'unauthorized' }));

    const res = await get('?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
  });

  it('rejects a non-UUID trigger id before reaching the service', async () => {
    const res = await request(server()).get(`/webhooks/${FLOW_ID}/not-a-uuid?hub.mode=subscribe`);
    expect(res.status).toBe(400);
    expect(ingress.verify).not.toHaveBeenCalled();
  });

  // The POST arm must be completely unaffected by the new route sharing its path.
  it('does not shadow the POST ingress route', async () => {
    ingress.ingress.mockResolvedValue({ challenge: { status: 200, body: '{"ok":true}' } });
    const res = await request(server()).post(`/webhooks/${FLOW_ID}/${TRIGGER_ID}`).send({ hello: 'world' });
    expect(res.status).toBe(200);
    expect(ingress.ingress).toHaveBeenCalled();
    expect(ingress.verify).not.toHaveBeenCalled();
  });
});
