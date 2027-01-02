import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import type { TokenUseDTO } from '../src/token-use/dto/tokenUse.dto.js';
import { useOfStep, TokenUseService } from '../src/token-use/services/tokenUse.service.js';
import { UsageOutboxService } from '../src/token-svc/services/usageOutbox.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet } from './helpers/tokenSvcNock.js';

describe('GET /organizations/:orgId/token-use (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let orgId: string;
  let otherOrgId: string;
  let admin: BootstrappedUser;
  let member: BootstrappedUser;

  beforeAll(async () => {
    disableUpstreamNet();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = moduleRef.get(DataSource);
    const jwt = moduleRef.get(JwtService);
    orgId = (await seedOrgAndFlow(ds)).org.organizationId;
    otherOrgId = (await seedOrgAndFlow(ds)).org.organizationId;
    admin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.BILLING_MANAGE], RoleENUM.ADMIN);
    member = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
    const use = useOfStep({ provider: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: 1_000_000, outputTokens: 1, cacheReadTokens: 2 });
    for (const org of [orgId, otherOrgId]) await app.get(TokenUseService).count(org, 'a', '2026-08-01T10:00:00Z', [use]);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await ds.query(`DELETE FROM "token_use_days" WHERE "organizationId" = ANY($1)`, [[orgId, otherOrgId]]);
    for (const user of [admin, member]) await deleteBootstrappedUser(ds, user);
    for (const org of [orgId, otherOrgId]) await deleteSeededOrg(ds, org);
    await app.close();
  });

  const get = (query: string, as = admin, org = orgId) => request(httpServer(app)).get(`/organizations/${org}/token-use${query}`).set('Authorization', `Bearer ${as.accessToken}`);
  const AUGUST = '?from=2026-08-01&to=2026-08-31';

  it('gives an admin the totals of the organization, without asking token-svc', async () => {
    const body = jsonBody<TokenUseDTO>(await get(AUGUST).expect(200));
    expect(body).toEqual({
      from: '2026-08-01',
      to: '2026-08-31',
      totals: { inputTokens: '1000000', outputTokens: '1', cacheReadTokens: '2', cacheWriteTokens: '0', calls: '1' },
      rows: [{ day: '2026-08-01', vendor: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '1000000', outputTokens: '1', cacheReadTokens: '2', cacheWriteTokens: '0', calls: '1', estimatedCostMicros: '2000010' }],
      hasTokenSvc: true,
    });
    expect(jsonBody<TokenUseDTO>(await get('?from=2026-08-02&to=2026-08-31').expect(200)).rows).toEqual([]);
  });

  it('a call of the assistant counts although token-svc cannot be reached', async () => {
    const { settled } = await app.get(UsageOutboxService).send({
      orgId,
      name: 'assist_turn',
      occurredAt: '2026-09-01T10:00:00Z',
      llm: 'openai',
      model: 'gpt-6-luna',
      inputTokens: '5',
      outputTokens: '6',
      idempotencyKey: randomUUID(),
      payer: { source: 'BYO' },
    });
    expect((await settled).outcome).toBe('waiting');
    await ds.query(`DELETE FROM "unsent_usage" WHERE "organizationId" = $1`, [orgId]);
    expect(jsonBody<TokenUseDTO>(await get('?from=2026-09-01&to=2026-09-01').expect(200)).totals).toMatchObject({ inputTokens: '5', outputTokens: '6' });
  });

  it('refuses a member, another organization and nobody', async () => {
    await get(AUGUST, member).expect(403);
    await get(AUGUST, admin, otherOrgId).expect(403);
    await request(httpServer(app)).get(`/organizations/${orgId}/token-use${AUGUST}`).expect(401);
  });

  it.each([
    ['', 'without days'],
    ['?from=2026-08-01', 'without the last day'],
    ['?from=2026-08-02&to=2026-08-01', 'the wrong way round'],
    ['?from=2026-02-30&to=2026-03-01', 'with a day that does not exist'],
    ['?from=0000-01-01&to=2026-03-01', 'with a year that does not exist'],
    ['?from=2026-08-01T00:00:00Z&to=2026-08-02', 'with a time'],
    ['?from=2026-08-01&from=2026-08-02&to=2026-08-03', 'with a day twice'],
    ['?from=2025-01-01&to=2026-01-02', 'over 366 days'],
  ])('refuses %s (%s)', async (query) => {
    await get(query).expect(400);
  });

  it('takes 366 days', async () => {
    await get('?from=2025-01-01&to=2026-01-01').expect(200);
  });
});
