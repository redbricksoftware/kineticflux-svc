import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import express from 'express';
import request from 'supertest';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import { WebhooksController } from './webhooks.controller.js';
import { WebhookIngressService } from '../services/webhookIngress.service.js';
import { WebhookRateLimitGuard } from '../guards/webhook-rate-limit.guard.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';
const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';

const ACCEPTED_ENVELOPE = {
  flowRunId: RUN_ID,
  organizationId: ORG_ID,
  flowId: FLOW_ID,
  triggerId: TRIGGER_ID,
  status: RunStatusENUM.QUEUED,
  enqueuedAt: '2026-08-03T00:00:00.000Z',
  links: { self: `/webhooks/${FLOW_ID}/${TRIGGER_ID}/runs/${RUN_ID}`, status: `/webhooks/${FLOW_ID}/${TRIGGER_ID}/runs/${RUN_ID}` },
};

/**
 * Real HTTP, not a direct handler call.
 *
 * The challenge branch overrides the status Nest already applied from
 * `@HttpCode(HttpStatus.ACCEPTED)` and swaps the content type. That interaction
 * lives entirely inside Nest's `@Res({ passthrough: true })` response
 * plumbing — a direct `controller.handle(...)` call would assert on a fake
 * `res` object and prove nothing about the bytes on the wire. So this suite
 * boots the controller behind a real Express adapter and reads the response.
 *
 * The ingress SERVICE is mocked here on purpose: what it decides is covered
 * exhaustively in `webhookIngress.service.spec.ts`. This file covers only the
 * translation from its result to an HTTP response.
 */
describe('WebhooksController (HTTP response shaping)', () => {
  let app: INestApplication;
  let ingress: { ingress: jest.Mock; verify: jest.Mock };

  beforeEach(async () => {
    ingress = { ingress: jest.fn(), verify: jest.fn().mockRejectedValue(new UnauthorizedException()) };
    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [{ provide: WebhookIngressService, useValue: ingress }],
    })
      .overrideGuard(WebhookRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    // Mirror main.ts so `req.rawBody` is populated exactly as in production.
    app.use(
      express.json({
        limit: '2mb',
        verify: (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer) => {
          req.rawBody = Buffer.from(buf);
        },
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  /** `getHttpServer()` is typed `any`; keep the widening in one place. */
  const server = (): Server => app.getHttpServer() as Server;

  const post = (body: unknown) =>
    request(server())
      .post(`/webhooks/${FLOW_ID}/${TRIGGER_ID}`)
      .send(body as object);

  it.each([200, 202])('answers what the vendor wants to read, with %s (svc-1025-01)', async (status) => {
    const body = { status: 'success', timestamp: '2026-12-23T10:00:00Z' };
    ingress.ingress.mockResolvedValue({ vendorAnswer: { status, body } });
    const res = await post({ meta: {} });
    expect([res.status, res.body]).toEqual([status, body]);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
  });

  it('a HEAD request gets an empty 200, whatever trigger it names, and a GET still needs its token (runner-083-05)', async () => {
    const path = `/webhooks/${FLOW_ID}/${TRIGGER_ID}`;
    const res = await request(server()).head(path);
    expect([res.status, res.text ?? '']).toEqual([200, '']);
    expect(ingress.verify).not.toHaveBeenCalled();
    expect(ingress.ingress).not.toHaveBeenCalled();
    await request(server()).head(`/webhooks/${FLOW_ID}/x`).expect(400);
    await request(server()).get(path).expect(401);
  });

  // ── Negative control: the 202 envelope must be byte-identical ─────────────

  it('answers the unchanged 202 envelope when ingress returns a run result', async () => {
    ingress.ingress.mockResolvedValue(ACCEPTED_ENVELOPE);

    const res = await post({ hello: 'world' });

    expect(res.status).toBe(202);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual(ACCEPTED_ENVELOPE);
  });

  it('still answers 202 for a body that LOOKS like a challenge when ingress does not treat it as one', async () => {
    // The response shape is decided by the service's result, never by sniffing
    // the request body in the controller.
    ingress.ingress.mockResolvedValue(ACCEPTED_ENVELOPE);

    const res = await post({ challenge: 'abc-123' });

    expect(res.status).toBe(202);
    expect(res.body).toEqual(ACCEPTED_ENVELOPE);
  });

  it('answers 200 to an event of a type that is not selected (runner-130-02)', async () => {
    ingress.ingress.mockResolvedValue({ ignored: true });

    const res = await post({ type: 'charge.succeeded' });

    expect([res.status, res.body]).toEqual([200, { status: 'ignored' }]);
  });

  // ── Challenge branch ──────────────────────────────────────────────────────

  it('answers a monday-shaped challenge with 200 + the exact JSON bytes', async () => {
    ingress.ingress.mockResolvedValue({ challenge: { status: 200, body: '{"challenge":"abc-123"}' } });

    const res = await post({ challenge: 'abc-123' });

    expect(res.status).toBe(200);
    // application/json, NOT the text/html Express would infer for a string body.
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.text).toBe('{"challenge":"abc-123"}');
    expect(res.body).toEqual({ challenge: 'abc-123' });
  });

  it('answers a zoom-shaped challenge with 200 + the exact JSON bytes', async () => {
    const body = JSON.stringify({ plainToken: 'tok', encryptedToken: 'a'.repeat(64) });
    ingress.ingress.mockResolvedValue({ challenge: { status: 200, body } });

    const res = await post({ event: 'endpoint.url_validation', payload: { plainToken: 'tok' } });

    expect(res.status).toBe(200);
    expect(res.text).toBe(body);
  });

  it('sends the responder body verbatim rather than re-serializing it', async () => {
    // Key spacing a re-encode would normalize away. Zoom/monday compare or hash
    // what they receive, so the exact bytes matter.
    const body = '{"challenge":  "spaced"}';
    ingress.ingress.mockResolvedValue({ challenge: { status: 200, body } });

    const res = await post({ challenge: 'spaced' });

    expect(res.text).toBe(body);
  });

  it('honours a non-200 status from the responder', async () => {
    ingress.ingress.mockResolvedValue({ challenge: { status: 204, body: '' } });

    const res = await post({ challenge: 'abc' });

    expect(res.status).toBe(204);
  });

  // ── Plumbing ──────────────────────────────────────────────────────────────

  it('passes the raw request bytes and lowercased headers through to ingress', async () => {
    ingress.ingress.mockResolvedValue(ACCEPTED_ENVELOPE);

    await request(server()).post(`/webhooks/${FLOW_ID}/${TRIGGER_ID}`).set('X-Zm-Signature', 'v0=deadbeef').set('Content-Type', 'application/json').send('{"event":"endpoint.url_validation"}');

    const [args] = ingress.ingress.mock.calls[0] as [{ flowId: string; triggerId: string; rawBody: Buffer; headers: Record<string, string> }];
    expect(args.flowId).toBe(FLOW_ID);
    expect(args.triggerId).toBe(TRIGGER_ID);
    expect(args.rawBody.toString('utf8')).toBe('{"event":"endpoint.url_validation"}');
    expect(args.headers['x-zm-signature']).toBe('v0=deadbeef');
  });

  it('rejects a non-UUID triggerId before reaching ingress', async () => {
    const res = await request(server()).post(`/webhooks/${FLOW_ID}/not-a-uuid`).send({});

    expect(res.status).toBe(400);
    expect(ingress.ingress).not.toHaveBeenCalled();
  });
});
