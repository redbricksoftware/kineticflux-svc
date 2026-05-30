import type { Server } from 'node:http';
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
