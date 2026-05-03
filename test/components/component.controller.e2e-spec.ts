import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import * as request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { ALL_MANIFESTS } from '@integrationbuilder/runner';
import { AppModule } from '../../src/app.module';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const USER_READ_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const USER_NONE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const JWT_SECRET = process.env.ACCESS_TOKEN_SECRET ?? 'dev-access-secret';

function makeToken(orgId: string, permissions: string[], userId: string): string {
  return jwt.sign(
    { sub: userId, username: 'comp-e2e@example.com', tokenVersion: 1,
      userPermissions: [{ organizationId: orgId, permissions }] },
    JWT_SECRET, { expiresIn: '1h' },
  );
}

describe('GET /organizations/:orgId/components (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  const TOKEN_READ_A = makeToken(ORG_A, ['FLOW_READ'], USER_READ_ID);
  const TOKEN_READ_B = makeToken(ORG_B, ['FLOW_READ'], USER_READ_ID);
  const TOKEN_NONE   = makeToken(ORG_A, [],            USER_NONE_ID);

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);

    await ds.query(
      `INSERT INTO "Organizations" ("organizationId", "name") VALUES ($1, 'Comp A') ON CONFLICT DO NOTHING`,
      [ORG_A],
    );
    await ds.query(
      `INSERT INTO "Organizations" ("organizationId", "name") VALUES ($1, 'Comp B') ON CONFLICT DO NOTHING`,
      [ORG_B],
    );
    await ds.query(
      `INSERT INTO "Users" ("userId", "emailOrUserName", "passwordHash", "isAccountActive", "tokenVersion")
       VALUES ($1, 'comp-read@test.com', 'x', true, 1) ON CONFLICT DO NOTHING`,
      [USER_READ_ID],
    );
    await ds.query(
      `INSERT INTO "Users" ("userId", "emailOrUserName", "passwordHash", "isAccountActive", "tokenVersion")
       VALUES ($1, 'comp-none@test.com', 'x', true, 1) ON CONFLICT DO NOTHING`,
      [USER_NONE_ID],
    );
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM "Users" WHERE "userId" IN ($1, $2)`, [USER_READ_ID, USER_NONE_ID]);
    await app.close();
  });

  it('401 without auth', async () => {
    await request(app.getHttpServer())
      .get(`/organizations/${ORG_A}/components`).expect(401);
  });

  it('403 with auth but missing FLOW_READ', async () => {
    await request(app.getHttpServer())
      .get(`/organizations/${ORG_A}/components`)
      .set('Authorization', `Bearer ${TOKEN_NONE}`).expect(403);
  });

  it('200 with FLOW_READ — returns ALL_MANIFESTS shape with cache header', async () => {
    const res = await request(app.getHttpServer())
      .get(`/organizations/${ORG_A}/components`)
      .set('Authorization', `Bearer ${TOKEN_READ_A}`).expect(200);

    expect(res.body).toHaveLength(ALL_MANIFESTS.length);
    expect(res.body[0]).toEqual(expect.objectContaining({
      componentId: expect.any(String),
      vendor: expect.any(String),
      category: expect.any(String),
      inputs: expect.any(Array),
      outputs: expect.any(Array),
    }));
    expect(res.headers['cache-control']).toBe('private, max-age=300');
  });

  it('returns identical body across two different orgs', async () => {
    const r1 = await request(app.getHttpServer())
      .get(`/organizations/${ORG_A}/components`)
      .set('Authorization', `Bearer ${TOKEN_READ_A}`).expect(200);
    const r2 = await request(app.getHttpServer())
      .get(`/organizations/${ORG_B}/components`)
      .set('Authorization', `Bearer ${TOKEN_READ_B}`).expect(200);
    expect(r1.body).toEqual(r2.body);
  });
});
