import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { mountSwagger } from './swagger.js';

@Controller('things')
class ThingsController {
  @Get()
  list(): string[] {
    return [];
  }
}

describe('mountSwagger (svc-061-02, svc-062-01)', () => {
  const before = { ...process.env };
  let app: INestApplication<Server>;

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'staging', ENABLE_SWAGGER: 'true', SWAGGER_USERNAME: 'docs', SWAGGER_PASSWORD: 'docs-pass' });
    const module = await Test.createTestingModule({ controllers: [ThingsController] }).compile();
    app = module.createNestApplication();
    mountSwagger(app);
    await app.init();
  });
  afterAll(async () => {
    process.env = before;
    await app.close();
  });

  const documents = ['/api/docs/openapi.json', '/api/docs/openapi.yaml'];

  it.each(['/api/docs', '/api/docs/', '/api/docs/swagger-ui-init.js', ...documents])('asks for the password at %s', async (path) => {
    await request(app.getHttpServer()).get(path).expect(401);
  });

  it.each(['/api/docs-json', '/api/docs-yaml', '/api/docs-yml', '/api-json', '/api-yaml'])('serves nothing at %s', async (path) => {
    await request(app.getHttpServer()).get(path).expect(404);
  });

  it.each(documents)('serves the document at %s to those who have it', async (path) => {
    const { text } = await request(app.getHttpServer()).get(path).auth('docs', 'docs-pass').buffer(true).expect(200);
    expect(text).toContain('/things');
  });
});
