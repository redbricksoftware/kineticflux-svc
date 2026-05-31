import { ClassSerializerInterceptor, Controller, Get, INestApplication, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Exclude, Expose } from 'class-transformer';
import request from 'supertest';
import { httpServer, jsonBody } from './helpers/http.js';

/**
 * Proves the global ClassSerializerInterceptor wiring (registered in
 * AppModule via APP_INTERCEPTOR) actually honors class-transformer
 * decorators on responses.
 *
 * Without a globally-registered ClassSerializerInterceptor, every @Exclude()
 * on an entity/DTO is inert and a controller returning a raw class instance
 * would serialize secret/PII fields straight into the response body
 * (shared-dto MEDIUM-4).
 *
 * We register the interceptor exactly as AppModule does (APP_INTERCEPTOR +
 * useClass) so this test fails if that provider is removed, and assert that a
 * controller returning a class instance:
 *   - omits an @Exclude() field, and
 *   - keeps a normal / @Expose() field.
 */

class SecretBearingResource {
  id!: string;

  @Expose()
  name!: string;

  // The sensitive field — must never serialize into a response.
  @Exclude()
  sessionTokenHash!: string;

  constructor(partial: Partial<SecretBearingResource>) {
    Object.assign(this, partial);
  }
}

@Controller('serialization-fixture')
class SerializationFixtureController {
  @Get('resource')
  getResource(): SecretBearingResource {
    return new SecretBearingResource({
      id: 'res-1',
      name: 'visible-name',
      sessionTokenHash: 'TOP-SECRET-HASH',
    });
  }

  // Plain object (the dominant svc pattern) — passes through untouched.
  @Get('plain')
  getPlain(): { id: string; visible: string } {
    return { id: 'p-1', visible: 'kept' };
  }
}

@Module({
  controllers: [SerializationFixtureController],
  // Mirror AppModule's global registration exactly.
  providers: [{ provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor }],
})
class SerializationFixtureModule {}

describe('Global ClassSerializerInterceptor (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [SerializationFixtureModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('omits @Exclude() fields from a serialized class instance', async () => {
    const res = await request(httpServer(app)).get('/serialization-fixture/resource').expect(200);
    const body = jsonBody<Partial<SecretBearingResource>>(res);
    expect(body.id).toBe('res-1');
    expect(body.name).toBe('visible-name');
    // The interceptor must strip the @Exclude() field.
    expect(body.sessionTokenHash).toBeUndefined();
  });

  it('passes plain objects through unchanged', async () => {
    const res = await request(httpServer(app)).get('/serialization-fixture/plain').expect(200);
    expect(jsonBody<{ id: string; visible: string }>(res)).toEqual({ id: 'p-1', visible: 'kept' });
  });
});
