/**
 * Unit tests for StripeWebhookController — the public Stripe ingress edge.
 *
 * svc holds NO Stripe secret; auth is the `stripe-signature` header, verified
 * downstream in token-svc. This edge's only job is to forward the EXACT raw
 * bytes captured by httpHardening.ts's `captureRawBody` verify hook plus the signature
 * header. Strategy: construct the controller directly (no TestingModule
 * needed — no guards to bypass since @Public() exempts it from the global
 * auth pipeline), mock TokenSvcClientService.forwardStripeWebhook.
 */
import { jest } from '@jest/globals';
import { BadRequestException, HttpStatus } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';

describe('StripeWebhookController (svc edge)', () => {
  it('forwards raw bytes + signature to token-svc', async () => {
    const client = { forwardStripeWebhook: jest.fn(() => Promise.resolve({ received: true, handled: true })) };
    const ctrl = new StripeWebhookController(client as never);
    const req = { rawBody: Buffer.from('{"id":"evt_1"}') };
    const res = await ctrl.receive(req, 't=1,v1=abc');
    expect(client.forwardStripeWebhook).toHaveBeenCalledWith(Buffer.from('{"id":"evt_1"}'), 't=1,v1=abc');
    expect(res).toEqual({ received: true });
  });

  it('400s when the signature header is missing', async () => {
    const ctrl = new StripeWebhookController({ forwardStripeWebhook: jest.fn() } as never);
    await expect(ctrl.receive({ rawBody: Buffer.from('{}') }, undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('400s when the raw body is missing (a second body parser ran and consumed the stream without the verify hook)', async () => {
    const client = { forwardStripeWebhook: jest.fn() };
    const ctrl = new StripeWebhookController(client as never);
    await expect(ctrl.receive({ rawBody: undefined }, 't=1,v1=abc')).rejects.toBeInstanceOf(BadRequestException);
    expect(client.forwardStripeWebhook).not.toHaveBeenCalled();
  });

  it('forwards the EXACT raw buffer byte-for-byte — never re-serializes through JSON.parse/stringify', async () => {
    // Key order + whitespace + unicode chosen so JSON.stringify(JSON.parse(raw))
    // would NOT round-trip to the same bytes — this is the case that breaks
    // Stripe's HMAC if the edge re-encodes instead of forwarding verbatim.
    const raw = Buffer.from('{ "b": 1,   "a": "café" }', 'utf8');
    const forwardStripeWebhook = jest.fn((..._args: [Buffer, string]) => Promise.resolve({ received: true }));
    const client = { forwardStripeWebhook };
    const ctrl = new StripeWebhookController(client as never);
    await ctrl.receive({ rawBody: raw }, 't=1,v1=abc');
    const forwarded = forwardStripeWebhook.mock.calls[0][0];
    expect(forwarded).toBe(raw); // same reference — no copy through a re-encode step
    expect(Buffer.compare(forwarded, raw)).toBe(0);
    expect(forwarded.toString('utf8')).not.toBe(JSON.stringify(JSON.parse(raw.toString('utf8')) as unknown));
  });

  it('does not swallow a token-svc error — propagates so Stripe sees a non-2xx and retries', async () => {
    const upstreamError = new BadRequestException({ upstreamStatus: 400 }, 'token-svc 400 on /v1/admin/billing/stripe/webhook');
    const client = { forwardStripeWebhook: jest.fn(() => Promise.reject(upstreamError)) };
    const ctrl = new StripeWebhookController(client as never);
    await expect(ctrl.receive({ rawBody: Buffer.from('{}') }, 't=1,v1=abc')).rejects.toBe(upstreamError);
  });

  it('@Public() is applied to the controller — exempts from the global AccessTokenGuard (Stripe cannot authenticate)', () => {
    const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, StripeWebhookController) as boolean;
    expect(isPublic).toBe(true);
  });

  it('route method responds 200 OK (not the Nest POST default of 201) — Stripe treats any 2xx as delivered', () => {
    const proto = StripeWebhookController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const httpCode = Reflect.getMetadata('__httpCode__', proto.receive) as number;
    expect(httpCode).toBe(HttpStatus.OK);
  });
});
