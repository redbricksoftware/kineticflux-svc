import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';

/** When all connections of Postgres are taken a closed one cannot reopen, and /health/ready would answer 503 on a server that works (svc-914-04). */
describe('The connection of the readiness check (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('stays open while nothing asks for it', async () => {
    const check = app.get<DataSource>(getDataSourceToken('health-primary'), { strict: false });
    const backend = (): Promise<unknown> => check.query('SELECT pg_backend_pid() AS pid');
    const first = await backend();
    await new Promise((resolve) => setTimeout(resolve, 11_000)); // pg closes an idle connection after 10 s unless told otherwise
    expect(await backend()).toEqual(first);
  });
});
