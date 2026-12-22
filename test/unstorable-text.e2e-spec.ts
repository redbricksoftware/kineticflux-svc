import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { httpServer } from './helpers/http.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** Half of a surrogate pair is valid in JSON, and Postgres refuses it, as it does NUL. Neither may answer 500 (svc-914-06). */
describe('Text that Postgres does not store (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });
  afterAll(() => app.close());

  it.each(['\uD800', '\uDC00x', 'a\0b'])('signs nobody in as %j', async (name) => {
    const status = (
      await request(httpServer(app))
        .post('/auth/login')
        .send({ emailOrUserName: `${name}@e2e.test`, password: 'x' })
    ).status;
    expect([400, 401]).toContain(status);
  });

  it.each(['\uD800', 'a\0b'])('sends no link to %j', async (name) => {
    const status = (
      await request(httpServer(app))
        .post('/auth/password-reset/request')
        .send({ emailOrUserName: `${name}@e2e.test` })
    ).status;
    expect([200, 201, 202, 204, 400]).toContain(status);
  });

  it.each(['a%00b', 'a%0Ab', 'a%E2%82%ACb'])('asks a caller without a token to sign in for the MCP server %s', async (slug) => {
    const res = await request(httpServer(app)).post(`/organizations/${randomUUID()}/mcp/${slug}`).send({}).expect(401);
    expect(res.headers['www-authenticate']).toContain(`/mcp/${slug}"`);
  });
});
