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
import { VaultClient } from '../../src/secretRefs/services/vault.client';

const ORG = '11111111-1111-1111-1111-111111111111';
const JWT_SECRET = process.env.ACCESS_TOKEN_SECRET ?? 'dev-access-secret';
const USER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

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

const TOKEN_EDIT = makeToken(ORG, ['FLOW_EDIT'], USER_ID);

describe('SecretRef CRUD (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let vaultWriteMock: jest.Mock;
  let vaultDeleteMock: jest.Mock;

  beforeAll(async () => {
    const vaultMockImpl = {
      write: jest.fn().mockResolvedValue(undefined),
      read: jest.fn().mockResolvedValue('value'),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(vaultMockImpl)
      .compile();

    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);

    vaultWriteMock = vaultMockImpl.write;
    vaultDeleteMock = vaultMockImpl.delete;

    await ds.query(
      `INSERT INTO "Organizations" ("organizationId", "name", "slug") VALUES ($1, 'Test', 'secretref-e2e-test') ON CONFLICT DO NOTHING`,
      [ORG],
    );
    // Seed test user for JWT validation
    await ds.query(
      `INSERT INTO "Users" ("userId", "emailOrUserName", "passwordHash", "isAccountActive", "tokenVersion")
       VALUES ($1, 'secretref-test-user@test.com', 'x', true, 1) ON CONFLICT DO NOTHING`,
      [USER_ID],
    );
  });

  afterAll(async () => {
    await ds.getRepository(FlowSecretBinding).delete({});
    await ds.getRepository(Flow).delete({ organizationId: ORG });
    await ds.getRepository(SecretRef).delete({ organizationId: ORG });
    await ds.query(`DELETE FROM "Users" WHERE "userId" = $1`, [USER_ID]);
    await app.close();
  });

  beforeEach(() => {
    vaultWriteMock.mockReset();
    vaultWriteMock.mockResolvedValue(undefined);
    vaultDeleteMock.mockReset();
    vaultDeleteMock.mockResolvedValue(undefined);
  });

  it('POST creates Vault entry then DB row', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${ORG}/secret-refs`)
      .set('Authorization', `Bearer ${TOKEN_EDIT}`)
      .send({
        name: 'test-1',
        kind: SecretKindENUM.API_KEY,
        value: 'plaintext',
      });
    expect(res.status).toBe(201);
    expect(res.body.secretRefId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).not.toHaveProperty('value');
    expect(vaultWriteMock).toHaveBeenCalledWith(
      `secret/data/orgs/${ORG}/${res.body.secretRefId}`,
      'plaintext',
    );
  });

  it('POST — Vault failure leaves no DB row', async () => {
    vaultWriteMock.mockRejectedValueOnce(new Error('vault down'));
    const before = await ds
      .getRepository(SecretRef)
      .count({ where: { organizationId: ORG } });
    const res = await request(app.getHttpServer())
      .post(`/organizations/${ORG}/secret-refs`)
      .set('Authorization', `Bearer ${TOKEN_EDIT}`)
      .send({ name: 'bad', kind: SecretKindENUM.API_KEY, value: 'x' });
    expect(res.status).toBeGreaterThanOrEqual(500);
    const after = await ds
      .getRepository(SecretRef)
      .count({ where: { organizationId: ORG } });
    expect(after).toBe(before);
  });

  it('GET lists active refs only', async () => {
    const r = await ds.getRepository(SecretRef).save({
      organizationId: ORG,
      name: 'inactive-ref',
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${ORG}/inactive`,
      isActive: false,
    });
    const res = await request(app.getHttpServer())
      .get(`/organizations/${ORG}/secret-refs`)
      .set('Authorization', `Bearer ${TOKEN_EDIT}`);
    expect(res.status).toBe(200);
    expect(
      res.body.find((x: { name: string }) => x.name === 'inactive-ref'),
    ).toBeUndefined();
    await ds.getRepository(SecretRef).delete({ secretRefId: r.secretRefId });
  });

  it('DELETE soft-deletes when bindings exist; hard-deletes otherwise', async () => {
    // Create a SecretRef with no bindings → hard delete
    const refUnused = await ds.getRepository(SecretRef).save({
      organizationId: ORG,
      name: 'unused',
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${ORG}/unused`,
      isActive: true,
    });
    const res1 = await request(app.getHttpServer())
      .delete(`/organizations/${ORG}/secret-refs/${refUnused.secretRefId}`)
      .set('Authorization', `Bearer ${TOKEN_EDIT}`);
    expect(res1.status).toBe(200);
    expect(res1.body.hardDeleted).toBe(true);
    expect(
      await ds
        .getRepository(SecretRef)
        .findOne({ where: { secretRefId: refUnused.secretRefId } }),
    ).toBeNull();

    // Create a SecretRef bound by a Flow → soft delete only
    const refUsed = await ds.getRepository(SecretRef).save({
      organizationId: ORG,
      name: 'used',
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${ORG}/used`,
      isActive: true,
    });
    const flow = await ds.getRepository(Flow).save({
      organizationId: ORG,
      name: 'has-binding',
      data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    await ds.getRepository(FlowSecretBinding).save({
      flowId: flow.flowId,
      nodeId: 'n1',
      secretRefId: refUsed.secretRefId,
      fieldPath: 'data.apiKey',
    });
    const res2 = await request(app.getHttpServer())
      .delete(`/organizations/${ORG}/secret-refs/${refUsed.secretRefId}`)
      .set('Authorization', `Bearer ${TOKEN_EDIT}`);
    expect(res2.status).toBe(200);
    expect(res2.body.hardDeleted).toBe(false);
    const stillThere = await ds.getRepository(SecretRef).findOneOrFail({
      where: { secretRefId: refUsed.secretRefId },
    });
    expect(stillThere.isActive).toBe(false);
  });
});
