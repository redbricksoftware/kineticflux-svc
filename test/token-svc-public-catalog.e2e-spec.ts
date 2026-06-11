import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import type { PublicLlmDTO } from '../src/token-svc/dto/index.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';

describe('Token-svc proxy — public catalog (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgAId: string;
  let memberA: BootstrappedUser;

  beforeAll(async () => {
    disableUpstreamNet();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    const fixture = await seedOrgAndFlow(ds);
    orgAId = fixture.org.organizationId;
    // Any authenticated user can browse the catalog; pick a minimal-permissions user.
    memberA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgAId);
    await app.close();
  });

  afterEach(() => nock.cleanAll());

  it('GET /token-svc/catalog/llms returns upstream list wrapped in envelope', async () => {
    tokenSvcAdminNock()
      .get('/v1/catalog/llms')
      .reply(200, { items: [{ id: 'llm-uuid-1', slug: 'anthropic', displayName: 'Anthropic' }], nextCursor: null });
    const res = await request(httpServer(app)).get('/token-svc/catalog/llms').set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
    const body = jsonBody<{ items: PublicLlmDTO[]; nextCursor: null }>(res);
    expect(body.items[0].slug).toBe('anthropic');
    expect(body.nextCursor).toBeNull();
  });

  it('GET /token-svc/catalog/models forwards llm filter and returns envelope', async () => {
    tokenSvcAdminNock()
      .get('/v1/catalog/models')
      .query({ llm: 'anthropic' })
      .reply(200, {
        items: [{ id: 'model-uuid-1', llmId: 'llm-uuid-1', slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isActive: true, retiredAt: null, currentPrice: null, llm: null }],
        nextCursor: null,
      });
    const res = await request(httpServer(app)).get('/token-svc/catalog/models?llm=anthropic').set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
    const body = jsonBody<{ items: unknown[]; nextCursor: null }>(res);
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.nextCursor).toBeNull();
  });

  it('GET /token-svc/catalog/llms returns 401 when no JWT', async () => {
    await request(httpServer(app)).get('/token-svc/catalog/llms').expect(401);
  });
});
