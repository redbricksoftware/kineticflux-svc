import type { Server } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Response } from 'supertest';

/**
 * Typed access to a supertest response body.
 *
 * `supertest`'s `Response.body` is typed `any`, which makes every `res.body.x`
 * access a `no-unsafe-member-access` violation. Funnel those accesses through
 * this single helper so the (unavoidable) widening lives in exactly one place
 * and each call site states the concrete shape it expects.
 *
 * @example
 *   const body = jsonBody<{ templateId: string }>(res);
 *   expect(body.templateId).toMatch(/.../);
 */
export function jsonBody<T>(res: Response): T {
  return res.body as T;
}

/**
 * `INestApplication.getHttpServer()` returns `any`; supertest's `request()`
 * accepts `http.Server`. Use this so the SUT server is strongly typed at the
 * call site without an inline cast.
 *
 * @example
 *   await request(httpServer(app)).get('/x').expect(200);
 */
export function httpServer(app: INestApplication): Server {
  return app.getHttpServer() as Server;
}

/**
 * Returns the v2 HMAC headers required by `InternalRunnerGuard` (RE-1 cutover).
 * The guard verifies HMAC-SHA256 over the v2 canonical string
 * `${method}\n${path}\n${ts}\n${nonce}\n${sha256hex(body)}` and rejects anything
 * without `x-internal-sig-version: 2`.
 *
 * `body` MUST be the SAME value passed to supertest's `.send(...)` — the guard
 * rehashes `req.rawBody` (the exact bytes supertest serializes), so the helper
 * hashes `JSON.stringify(body)` to match. Omit `body` for bodyless GETs.
 *
 * @example
 *   const body = { foo: 1 };
 *   await request(httpServer(app))
 *     .post('/internal/runs/runId/resolve-secrets')
 *     .set(internalHmacHeaders(token, 'POST', '/internal/runs/runId/resolve-secrets', body))
 *     .send(body);
 */
export function internalHmacHeaders(secret: string, method: string, path: string, body?: unknown): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(16).toString('hex');
  const bodyStr = body === undefined ? '' : JSON.stringify(body);
  const bodyHash = createHash('sha256').update(bodyStr).digest('hex');
  const sig = createHmac('sha256', secret).update(`${method}\n${path}\n${ts}\n${nonce}\n${bodyHash}`).digest('hex');
  return {
    'x-internal-timestamp': ts,
    'x-internal-nonce': nonce,
    'x-internal-sig-version': '2',
    'x-internal-signature': sig,
  };
}
