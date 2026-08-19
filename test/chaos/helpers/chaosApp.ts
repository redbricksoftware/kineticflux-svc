/**
 * Builds the Nest app the way `src/main.ts` does.
 *
 * `createNestApplication()` on its own gives a DIFFERENT application from the
 * one production runs: no global exception filter, no validation pipe, no
 * rawBody capture. That is fatal for a chaos tier, because the behaviours it
 * asserts live almost entirely in the global pipeline —
 *
 *  - `GlobalExceptionFilter` is what turns an infra failure into
 *    `503 DB_UNAVAILABLE` + `Retry-After` (RES-SVC-5) and what reads
 *    `retryAfterSeconds` off any exception that offers one. Without it, Nest's
 *    default filter answers a bare 503 with no header and the assertion fails
 *    for a reason that has nothing to do with the outage.
 *  - `captureRawBody` is what lets `InternalRunnerGuard` verify the v2 HMAC
 *    body binding. Without it, every signed internal call 401s and a test
 *    expecting a 503 fails against the wrong layer.
 *
 * Only the request-path pieces are mirrored. CORS, Swagger, `trust proxy`,
 * OTEL and shutdown hooks are deliberately left out: none of them affects what
 * these specs assert, and each would drag more of `main.ts`'s env surface in.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import express from 'express';

export async function createChaosApp(moduleRef: TestingModule): Promise<INestApplication> {
  // `bodyParser: false` so the explicit express.json below — the one carrying
  // the `verify` hook — is the only JSON parser on the stack, exactly as
  // main.ts arranges it.
  const app = moduleRef.createNestApplication({ bodyParser: false });

  const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
    req.rawBody = Buffer.from(buf);
  };
  app.use(express.json({ verify: captureRawBody }));

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  const { GlobalExceptionFilter } = await import('../../../src/exception.filter.js');
  app.useGlobalFilters(new GlobalExceptionFilter());

  // listen(0), not init(): several scenarios assert that the HTTP port gets
  // BOUND at all, which is the concrete symptom of the RES-SVC-2 boot hang —
  // `init()` alone would not catch it.
  await app.listen(0);
  return app;
}
