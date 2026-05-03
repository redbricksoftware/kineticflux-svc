import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  Flow,
  FlowSecretBinding,
  SecretRef,
  SecretKindENUM,
} from '@integrationbuilder/shared-dto';
import { DataSource } from 'typeorm';
import * as request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { AppModule } from '../../src/app.module';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG = '22222222-2222-2222-2222-222222222222';
const JWT_SECRET = process.env.ACCESS_TOKEN_SECRET ?? 'dev-access-secret';

/**
 * Sign a test JWT with the given permissions for the org.
 * The access strategy validates user exists + tokenVersion matches, so we seed
 * a lightweight user row and use tokenVersion=1 in both.
 */
function makeToken(
  orgId: string,
  permissions: string[],
  userId: string,
): string {
  return jwt.sign(
    {
      sub: userId,
      username: 'testuser@example.com',
      tokenVersion: 1,
      userPermissions: [{ organizationId: orgId, permissions }],
    },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

const USER_EDIT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER_READ_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

describe('PATCH /organizations/:orgId/flows/:flowId (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let flowId: string;
  let secretRefId: string;
  let crossOrgSecretRefId: string;

  const TOKEN_FLOW_EDIT = makeToken(ORG, ['FLOW_EDIT'], USER_EDIT_ID);
  const TOKEN_FLOW_READ = makeToken(ORG, ['FLOW_READ'], USER_READ_ID);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);

    // Seed: orgs, test users (needed by AccessTokenStrategy.validate), secret-refs, empty flow
    await ds.query(
      `INSERT INTO "Organizations" ("organizationId", "name", "slug") VALUES ($1, 'Test', 'flow-e2e-test') ON CONFLICT DO NOTHING`,
      [ORG],
    );
    await ds.query(
      `INSERT INTO "Organizations" ("organizationId", "name", "slug") VALUES ($1, 'Other', 'flow-e2e-other') ON CONFLICT DO NOTHING`,
      [OTHER_ORG],
    );
    // Seed test users — token strategy checks user exists + isAccountActive + tokenVersion
    await ds.query(
      `INSERT INTO "Users" ("userId", "emailOrUserName", "passwordHash", "isAccountActive", "tokenVersion")
       VALUES ($1, 'flow-edit-user@test.com', 'x', true, 1) ON CONFLICT DO NOTHING`,
      [USER_EDIT_ID],
    );
    await ds.query(
      `INSERT INTO "Users" ("userId", "emailOrUserName", "passwordHash", "isAccountActive", "tokenVersion")
       VALUES ($1, 'flow-read-user@test.com', 'x', true, 1) ON CONFLICT DO NOTHING`,
      [USER_READ_ID],
    );

    const ref = await ds.getRepository(SecretRef).save({
      organizationId: ORG,
      name: 'Stripe Test',
      kind: SecretKindENUM.API_KEY,
      vaultPath: 'secret/data/orgs/test/stripe',
      isActive: true,
    });
    secretRefId = ref.secretRefId;

    const otherRef = await ds.getRepository(SecretRef).save({
      organizationId: OTHER_ORG,
      name: 'Other Org Stripe',
      kind: SecretKindENUM.API_KEY,
      vaultPath: 'secret/data/orgs/other/stripe',
      isActive: true,
    });
    crossOrgSecretRefId = otherRef.secretRefId;

    const flow = await ds.getRepository(Flow).save({
      organizationId: ORG,
      name: 'Test flow',
      isActive: true,
      data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    flowId = flow.flowId;
  });

  afterAll(async () => {
    await ds.getRepository(FlowSecretBinding).delete({ flowId });
    await ds.getRepository(Flow).delete({ flowId });
    await ds.getRepository(SecretRef).delete({ secretRefId });
    await ds
      .getRepository(SecretRef)
      .delete({ secretRefId: crossOrgSecretRefId });
    await ds.query(`DELETE FROM "Users" WHERE "userId" IN ($1, $2)`, [
      USER_EDIT_ID,
      USER_READ_ID,
    ]);
    await app.close();
  });

  const validNode = (id = 'n1', extras: Record<string, unknown> = {}) => ({
    id,
    type: 'httpRequest',
    position: { x: 0, y: 0 },
    data: { method: 'GET', url: 'https://example.com', ...extras },
  });

  it('happy path — saves and rebuilds bindings', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
      .send({
        data: {
          nodes: [validNode('n1', { apiKey: secretRefId })],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      });
    expect(res.status).toBe(200);
    const bindings = await ds
      .getRepository(FlowSecretBinding)
      .find({ where: { flowId } });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      nodeId: 'n1',
      secretRefId,
      fieldPath: 'data.apiKey',
    });
  });

  it('rejects cross-org secret ref with 422 SECRET_REF_WRONG_ORG', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
      .send({
        data: {
          nodes: [validNode('n1', { apiKey: crossOrgSecretRefId })],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      });
    expect(res.status).toBe(422);
    expect(res.body.errors).toContainEqual(
      expect.objectContaining({
        code: 'SECRET_REF_WRONG_ORG',
        secretRefId: crossOrgSecretRefId,
      }),
    );
  });

  it('rejects cycles with 422 CYCLE_DETECTED', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
      .send({
        data: {
          nodes: [validNode('a'), validNode('b')],
          edges: [
            { id: 'e1', source: 'a', target: 'b' },
            { id: 'e2', source: 'b', target: 'a' },
          ],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      });
    expect(res.status).toBe(422);
    expect(res.body.errors).toContainEqual(
      expect.objectContaining({ code: 'CYCLE_DETECTED' }),
    );
  });

  it('rejects oversized graph with 413', async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => validNode(`n${i}`));
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
      .send({
        data: { nodes: tooMany, edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      });
    expect(res.status).toBe(413);
  });

  it('rename-only patch skips validator and bindings', async () => {
    const before = await ds
      .getRepository(FlowSecretBinding)
      .find({ where: { flowId } });
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
      .send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    const after = await ds
      .getRepository(FlowSecretBinding)
      .find({ where: { flowId } });
    expect(after.map((b) => b.flowSecretBindingId).sort()).toEqual(
      before.map((b) => b.flowSecretBindingId).sort(),
    );
  });

  it('FLOW_READ token gets 403 on PATCH', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${ORG}/flows/${flowId}`)
      .set('Authorization', `Bearer ${TOKEN_FLOW_READ}`)
      .send({ name: 'Nope' });
    expect(res.status).toBe(403);
  });

  // Task 20: rollback test
  it('rollback — if binding insert fails, Flow.data is unchanged', async () => {
    // Seed the flow with a clean empty graph first
    await ds.getRepository(Flow).update(
      { flowId },
      {
        data: {
          nodes: [],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    await ds.getRepository(FlowSecretBinding).delete({ flowId });

    const before = await ds
      .getRepository(Flow)
      .findOneOrFail({ where: { flowId } });

    // Use a DB trigger to force insert failure
    await ds.query(`
      CREATE OR REPLACE FUNCTION _test_fail_binding_insert()
        RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced by test'; END; $$ LANGUAGE plpgsql
    `);
    await ds.query(`
      CREATE TRIGGER tmp_fail_binding
        BEFORE INSERT ON "FlowSecretBindings"
        FOR EACH ROW EXECUTE FUNCTION _test_fail_binding_insert()
    `);

    try {
      const res = await request(app.getHttpServer())
        .patch(`/organizations/${ORG}/flows/${flowId}`)
        .set('Authorization', `Bearer ${TOKEN_FLOW_EDIT}`)
        .send({
          data: {
            nodes: [validNode('n1', { apiKey: secretRefId })],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
          },
        });

      expect(res.status).toBeGreaterThanOrEqual(500);

      const after = await ds
        .getRepository(Flow)
        .findOneOrFail({ where: { flowId } });
      expect(after.data).toEqual(before.data); // data did not change
    } finally {
      // Tear down the trigger in finally block so subsequent tests aren't affected
      // even if the request or assertions fail
      await ds.query(
        `DROP TRIGGER IF EXISTS tmp_fail_binding ON "FlowSecretBindings"`,
      );
      await ds.query(`DROP FUNCTION IF EXISTS _test_fail_binding_insert()`);
    }
  });
});
