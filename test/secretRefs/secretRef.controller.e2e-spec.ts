import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { ConnectorAuthTypeENUM, Flow, FlowSecretBinding, FlowVersion, InputTypeENUM, PermissionENUM, SecretAccessActionENUM, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { AppModule } from '../../src/app.module.js';
import { VaultClient, type AccessContext } from '../../src/secretRefs/services/vault.client.js';
import { ConnectorInstanceService } from '../../src/connectors/services/connectorInstance.service.js';
import { reissueOAuthSecretAndUpsertInstance } from '../../src/connectors/services/reissueOAuthInstance.util.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { SecretAccessLogService } from '../../src/secretRefs/services/secretAccessLog.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';

/** DELETE /secret-refs/:id soft-delete result envelope. */
interface DeleteResult {
  hardDeleted: boolean;
}

describe('SecretRef CRUD (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let userEdit: BootstrappedUser;
  let vaultWriteMock: jest.Mock;
  // softDelete's hard branch PURGES the path (kvDeleteMetadata), it does not
  // soft-delete the current version (vault.delete) — see F3 in secretRef.service.
  let vaultPurgeMock: jest.Mock;
  let auditLogSvc: SecretAccessLogService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    auditLogSvc = module.get(SecretAccessLogService);

    // Get refs to the mocks so tests can control them
    const vaultMock = module.get<VaultClient & { write: jest.Mock; kvDeleteMetadata: jest.Mock; read: jest.Mock }>(VaultClient);
    vaultWriteMock = vaultMock.write;
    vaultPurgeMock = vaultMock.kvDeleteMetadata;

    // Wire write mock to also fire audit records (simulates real VaultClient behavior).
    // Defer the record() 100ms so the SecretRef DB row is saved before the FK-constrained insert.
    vaultWriteMock.mockImplementation((_path: string, _value: string, ctx?: AccessContext) => {
      if (ctx) {
        setTimeout(() => {
          void auditLogSvc.record({
            organizationId: ctx.organizationId,
            secretRefId: ctx.secretRefId,
            actorType: ctx.actorType,
            actorId: ctx.actorId,
            action: SecretAccessActionENUM.WRITE,
            source: ctx.source,
            ipAddress: ctx.ipAddress,
            succeeded: true,
            ts: new Date(),
          });
        }, 100);
      }
      return Promise.resolve();
    });

    vaultPurgeMock.mockImplementation((_path: string, ctx?: AccessContext) => {
      if (ctx) {
        // Omit secretRefId to avoid FK race: repo.remove() may delete the SecretRef
        // before the async audit insert completes.
        void auditLogSvc.record({
          organizationId: ctx.organizationId,
          secretRefId: undefined,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: SecretAccessActionENUM.DELETE,
          source: ctx.source,
          ipAddress: ctx.ipAddress,
          succeeded: true,
          ts: new Date(),
        });
      }
      return Promise.resolve();
    });

    org = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.SECRET_MANAGE]);
  }, 60_000);

  afterAll(async () => {
    // Order matters: one test in this file stamps a manually-created
    // FlowVersion's createdByUserId with userEdit's id (line ~278). That FK
    // (FK_94fc26fc94a4f8b96f09bb0b79e, InitialSchema, no ON DELETE) blocks
    // deleting a user still referenced by a flow_versions row, so userEdit
    // must survive until deleteSeededOrg has removed it — same hazard
    // seedFixtures.ts's seedOrgAndFlow doc comment warns about, same fix as
    // flow-binding-version-scope.e2e-spec.ts.
    if (org) {
      // Delete audit logs before org teardown (FK constraint)
      await ds.getRepository(SecretAccessLog).delete({ organizationId: org.org.organizationId });
      await deleteSeededOrg(ds, org.org.organizationId);
    }
    if (userEdit) await deleteBootstrappedUser(ds, userEdit);
    await app.close();
  });

  beforeEach(() => {
    vaultWriteMock.mockClear();
    vaultPurgeMock.mockClear();
    // Re-apply audit-record implementations. 100ms defer ensures the SecretRef
    // DB row is committed before the FK-constrained audit log insert fires.
    vaultWriteMock.mockImplementation((_path: string, _value: string, ctx?: AccessContext) => {
      if (ctx) {
        setTimeout(() => {
          void auditLogSvc.record({
            organizationId: ctx.organizationId,
            secretRefId: ctx.secretRefId,
            actorType: ctx.actorType,
            actorId: ctx.actorId,
            action: SecretAccessActionENUM.WRITE,
            source: ctx.source,
            ipAddress: ctx.ipAddress,
            succeeded: true,
            ts: new Date(),
          });
        }, 100);
      }
      return Promise.resolve();
    });
    vaultPurgeMock.mockImplementation((_path: string, ctx?: AccessContext) => {
      if (ctx) {
        // Omit secretRefId to avoid FK race: repo.remove() may delete the SecretRef
        // before the async audit insert completes (ON DELETE SET NULL doesn't help
        // for new inserts that fire concurrently with the delete).
        void auditLogSvc.record({
          organizationId: ctx.organizationId,
          secretRefId: undefined,
          actorType: ctx.actorType,
          actorId: ctx.actorId,
          action: SecretAccessActionENUM.DELETE,
          source: ctx.source,
          ipAddress: ctx.ipAddress,
          succeeded: true,
          ts: new Date(),
        });
      }
      return Promise.resolve();
    });
  });

  it('POST creates Vault entry then DB row', async () => {
    const name = `test-1-${Date.now()}`;
    const res = await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/secret-refs`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({
      name,
      kind: SecretKindENUM.API_KEY,
      value: 'plaintext',
    });
    expect(res.status).toBe(201);
    const created = jsonBody<SecretRef>(res);
    expect(created.secretRefId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created).not.toHaveProperty('value');
    // The service passes the suffix-only path to VaultClient.write(); the
    // client internally prepends `secret/data/` when calling the Vault HTTP API.
    // The mock sits at the VaultClient boundary, so it receives the suffix only.
    // Every value has a path of its own, which the row points to.
    expect(created.vaultPath).toMatch(new RegExp(`^orgs/${org.org.organizationId}/[0-9a-f-]{36}$`));
    expect(vaultWriteMock).toHaveBeenCalledWith(created.vaultPath, 'plaintext', expect.any(Object));
  });

  it('POST creates a SecretRef and writes a SecretAccessLog WRITE row', async () => {
    const name = `audit-test-${Date.now()}`;
    const res = await request(httpServer(app))
      .post(`/organizations/${org.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({
        name,
        kind: SecretKindENUM.GENERIC,
        value: 'plaintext-value',
      })
      .expect(201);

    const secretRefId = jsonBody<SecretRef>(res).secretRefId;
    expect(secretRefId).toEqual(expect.any(String));

    // Poll for the fire-and-forget audit insert rather than a fixed sleep.
    let logs: SecretAccessLog[] = [];
    for (let i = 0; i < 20; i++) {
      logs = await ds.getRepository(SecretAccessLog).find({
        where: { secretRefId, action: SecretAccessActionENUM.WRITE },
      });
      if (logs.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0].succeeded).toBe(true);
    expect(logs[0].actorId).toBe(userEdit.user.userId);
  });

  it('POST — Vault failure leaves no DB row', async () => {
    // Override to throw without recording audit
    vaultWriteMock.mockRejectedValueOnce(new Error('vault down'));
    const before = await ds.getRepository(SecretRef).count({ where: { organizationId: org.org.organizationId } });
    const res = await request(httpServer(app))
      .post(`/organizations/${org.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ name: `bad-${Date.now()}`, kind: SecretKindENUM.API_KEY, value: 'x' });
    expect(res.status).toBeGreaterThanOrEqual(500);
    const after = await ds.getRepository(SecretRef).count({ where: { organizationId: org.org.organizationId } });
    expect(after).toBe(before);
  });

  it('GET lists active refs only (no audit row for list)', async () => {
    const r = await ds.getRepository(SecretRef).save({
      organizationId: org.org.organizationId,
      name: `inactive-ref-${Date.now()}`,
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${org.org.organizationId}/inactive`,
      isActive: false,
    });
    const res = await request(httpServer(app)).get(`/organizations/${org.org.organizationId}/secret-refs`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(res.status).toBe(200);
    expect(jsonBody<SecretRef[]>(res).find((x) => x.name === r.name)).toBeUndefined();
    await ds.getRepository(SecretRef).delete({ secretRefId: r.secretRefId });
  });

  it('DELETE soft-deletes when bindings exist; hard-deletes otherwise', async () => {
    // Create a SecretRef with no bindings → hard delete
    const refUnused = await ds.getRepository(SecretRef).save({
      organizationId: org.org.organizationId,
      name: `unused-${Date.now()}`,
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${org.org.organizationId}/unused`,
      isActive: true,
    });
    const res1 = await request(httpServer(app)).delete(`/organizations/${org.org.organizationId}/secret-refs/${refUnused.secretRefId}`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(res1.status).toBe(200);
    expect(jsonBody<DeleteResult>(res1).hardDeleted).toBe(true);
    expect(await ds.getRepository(SecretRef).findOne({ where: { secretRefId: refUnused.secretRefId } })).toBeNull();

    // Await fire-and-forget audit insert and verify audit log for DELETE.
    // The hard-deleted SecretRef row is removed, so we query by org + action.
    // Poll instead of a fixed sleep so flakiness on slow CI is avoided.
    let deleteLogs: SecretAccessLog[] = [];
    for (let i = 0; i < 20; i++) {
      deleteLogs = await ds.getRepository(SecretAccessLog).find({
        where: {
          organizationId: org.org.organizationId,
          action: SecretAccessActionENUM.DELETE,
        },
        order: { createdAt: 'DESC' },
      });
      if (deleteLogs.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    // Assert every DELETE audit row for this org succeeded (order-independent).
    expect(deleteLogs.length).toBeGreaterThanOrEqual(1);
    expect(deleteLogs.every((l) => l.succeeded)).toBe(true);

    // Create a SecretRef bound by a Flow → soft delete only
    const refUsed = await ds.getRepository(SecretRef).save({
      organizationId: org.org.organizationId,
      name: `used-${Date.now()}`,
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${org.org.organizationId}/used`,
      isActive: true,
    });
    const flow = await ds.getRepository(Flow).save({
      organizationId: org.org.organizationId,
      name: 'has-binding',
      data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    // DTO-ARCH-002: bindings are version-scoped, so the row needs a real
    // FlowVersion to point at (FK + NOT NULL).
    const flowVersion = await ds.getRepository(FlowVersion).save({
      organizationId: org.org.organizationId,
      flowId: flow.flowId,
      versionNumber: 1,
      data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      createdByUserId: userEdit.user.userId,
    });
    await ds.getRepository(FlowSecretBinding).save({
      organizationId: org.org.organizationId,
      flowId: flow.flowId,
      flowVersionId: flowVersion.flowVersionId,
      nodeId: 'n1',
      secretRefId: refUsed.secretRefId,
      fieldPath: 'data.apiKey',
    });
    const res2 = await request(httpServer(app)).delete(`/organizations/${org.org.organizationId}/secret-refs/${refUsed.secretRefId}`).set('Authorization', `Bearer ${userEdit.accessToken}`);
    expect(res2.status).toBe(200);
    expect(jsonBody<DeleteResult>(res2).hardDeleted).toBe(false);
    const stillThere = await ds.getRepository(SecretRef).findOneOrFail({
      where: { secretRefId: refUsed.secretRefId },
    });
    expect(stillThere.isActive).toBe(false);
  });

  describe('a secret that something in the organization uses needs the right to manage that too (svc-934-01)', () => {
    const uses: Array<[string, PermissionENUM | null, (orgId: string, secretRefId: string) => Promise<unknown>]> = [
      [
        'an OAuth connection',
        PermissionENUM.CONNECTOR_MANAGE,
        (orgId, id) => ds.query(`INSERT INTO "connector_instances" ("organizationId", "connectorId", "name", "secretRefId") SELECT $1, "connectorId", 'i-' || $2::uuid, $2::uuid FROM "connectors" LIMIT 1 RETURNING 1`, [orgId, id]),
      ],
      [
        'the signature of a trigger',
        PermissionENUM.FLOW_EDIT,
        (orgId, id) => ds.query(`INSERT INTO "triggers" ("organizationId", "flowId", "vertexId", "kind", "signingSecretRefId") VALUES ($1, $3, 'v-' || $2::uuid, 'WEBHOOK', $2::uuid) RETURNING 1`, [orgId, id, org.flow.flowId]),
      ],
      [
        'the API key of a trigger',
        PermissionENUM.FLOW_EDIT,
        (orgId, id) => ds.query(`INSERT INTO "triggers" ("organizationId", "flowId", "vertexId", "kind", "pollingSecretRefId") VALUES ($1, $3, 'v-' || $2::uuid, 'WEBHOOK', $2::uuid) RETURNING 1`, [orgId, id, org.flow.flowId]),
      ],
      [
        'the outbound webhooks of a flow',
        PermissionENUM.FLOW_EDIT,
        (orgId, id) => ds.query(`WITH u AS (UPDATE "flows" SET "webhookSecretRefId" = $2 WHERE "organizationId" = $1 AND "flowId" = $3 RETURNING 1) SELECT * FROM u`, [orgId, id, org.flow.flowId]),
      ],
      [
        'the Assist of the organization',
        PermissionENUM.ASSIST_ORG_CONFIGURE,
        (orgId, id) => ds.query(`INSERT INTO "assist_org_configs" ("organizationId", "provider", "modelId", "apiKeySecretRefId") VALUES ($1, 'ANTHROPIC', 'm', $2) RETURNING 1`, [orgId, id]),
      ],
      [
        'the billing of the organization',
        null,
        (orgId, id) => ds.query(`INSERT INTO "token_webhook_configs" ("organizationId", "billingWebhookSecretRefId") VALUES ($1, $2) ON CONFLICT ("organizationId") DO UPDATE SET "billingWebhookSecretRefId" = $2 RETURNING 1`, [orgId, id]),
      ],
    ];

    const bind = (secretRefId: string) => ds.getRepository(FlowSecretBinding).save({ organizationId: org.org.organizationId, flowId: org.flow.flowId, flowVersionId: org.flow.draftVersionId!, nodeId: secretRefId, fieldPath: 'data.x', secretRefId });

    it('a connection that begins to use it while the new value is on its way to Vault counts (svc-944-04)', async () => {
      const orgId = org.org.organizationId;
      const { secretRefId } = await app.get(SecretRefService).create(orgId, { name: 'linked late', kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      vaultWriteMock.mockImplementationOnce(() => uses[0][2](orgId, secretRefId));
      await request(httpServer(app)).put(`/organizations/${orgId}/secret-refs/${secretRefId}/value`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ value: 'mine' }).expect(403);
      expect(await ds.query(`SELECT "valueVersion" FROM "secret_refs" WHERE "secretRefId" = $1`, [secretRefId])).toEqual([{ valueVersion: 0 }]);
      await ds.query(`DELETE FROM "connector_instances" WHERE "secretRefId" = $1`, [secretRefId]);
    });

    it('the Assist key of a person: only they can set it, but whoever manages the Assist of the organization can delete it (svc-944-01)', async () => {
      const orgId = org.org.organizationId;
      const { secretRefId } = await app.get(SecretRefService).create(orgId, { name: `__assist_user_key__${orgId}`, kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      await ds.query(`INSERT INTO "assist_user_configs" ("organizationId", "userId", "provider", "modelId", "apiKeySecretRefId") VALUES ($1, $2, 'ANTHROPIC', 'm', $3)`, [orgId, userEdit.user.userId, secretRefId]);
      const manager = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.SECRET_MANAGE, PermissionENUM.ASSIST_ORG_CONFIGURE]);
      const other = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.SECRET_MANAGE]);
      try {
        const path = `/organizations/${orgId}/secret-refs/${secretRefId}`;
        await request(httpServer(app)).put(`${path}/value`).set('Authorization', `Bearer ${manager.accessToken}`).send({ value: 'mine' }).expect(403);
        await request(httpServer(app)).delete(path).set('Authorization', `Bearer ${other.accessToken}`).expect(403);
        await request(httpServer(app)).delete(path).set('Authorization', `Bearer ${manager.accessToken}`).expect(200);
        // Their Assist goes back to that of the organization, and does not point to nothing.
        expect(await ds.query(`SELECT 1 FROM "assist_user_configs" WHERE "organizationId" = $1`, [orgId])).toEqual([]);
      } finally {
        await ds.query(`DELETE FROM "assist_user_configs" WHERE "organizationId" = $1`, [orgId]);
        for (const u of [manager, other]) await deleteBootstrappedUser(ds, u);
      }
    });

    it.each(['connector-instance:x', '__assist_user_key__x', '__assist_org_key__x', 'token-svc/billing-webhook-secret/x'])('nobody can create one with a name that svc gives: %s (svc-944-02)', async (name) => {
      await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/secret-refs`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ name, kind: SecretKindENUM.API_KEY, value: 'v' }).expect(400);
    });

    describe('secrets of svc itself cannot be read through a flow or a connection (svc-944-05)', () => {
      const isSecretInput = (i: { type: unknown }) => String(i.type) === String(InputTypeENUM.SECRET);
      const component = ALL_MANIFESTS.find((m) => m.inputs.some(isSecretInput))!;
      const create = async (name: string) => (await app.get(SecretRefService).create(org.org.organizationId, { name, kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId)).secretRefId;
      const save = (secretRefId: string) =>
        request(httpServer(app))
          .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
          .set('Authorization', `Bearer ${userEdit.accessToken}`)
          .send({ data: { nodes: [{ id: 'n', type: 'component', position: { x: 0, y: 0 }, data: { componentId: component.componentId, [component.inputs.find(isSecretInput)!.name]: secretRefId } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } });

      it.each(['token-svc/billing-webhook-secret/y', '__assist_org_key__y', '__assist_user_key__y', 'connector-instance:y'])('%s: a flow with it is not saved', async (name) => {
        const id = await create(name);
        const res = await save(id);
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({ invalidSecretRefIds: [id] });
      });

      it('nor one with the token of an OAuth connection, but one with a secret of the organization that a connection uses too', async () => {
        const orgId = org.org.organizationId;
        const id = await create('Slack OAuth — y');
        await uses[0][2](orgId, id);
        try {
          await save(id).expect(200);
          await ds.query(`UPDATE "connector_instances" SET "metadata" = '{"oauthAccountId":"T1"}' WHERE "secretRefId" = $1`, [id]);
          await save(id).expect(422);
          // The list says the same, for pickers.
          const own = await create('own y');
          const reserved = await create('token-svc/billing-webhook-secret/list');
          const list = jsonBody<Array<{ secretRefId: string; bindable: boolean }>>(await request(httpServer(app)).get(`/organizations/${orgId}/secret-refs`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(200));
          expect([own, id, reserved].map((x) => list.find((r) => r.secretRefId === x)?.bindable)).toEqual([true, false, false]);
        } finally {
          await ds.query(`DELETE FROM "connector_instances" WHERE "secretRefId" = $1`, [id]);
          await ds.getRepository(FlowSecretBinding).delete({ organizationId: orgId, secretRefId: id });
        }
      });

      it.each(['token-svc/billing-webhook-secret/z', '__assist_org_key__z', '__assist_user_key__z'])('%s: no connection gets it, and nothing reads it for one', async (name) => {
        const orgId = org.org.organizationId;
        const id = await create(name);
        const [{ connectorId }] = await ds.query<Array<{ connectorId: string }>>(`SELECT "connectorId" FROM "connectors" LIMIT 1`);
        const instances = app.get(ConnectorInstanceService);
        await expect(instances.create(orgId, { connectorId, name: 'thief', secretRefId: id } as never, userEdit.user.userId, { managesSecrets: true })).rejects.toMatchObject({ status: 422, response: { code: 'SECRET_RESERVED' } });
        await expect(app.get(SecretRefService).resolve(orgId, id, 'runner-credential-resolver')).rejects.toMatchObject({ status: 403 });
      });
    });

    describe('the credentials of a connection belong to that connection', () => {
      const orgId = () => org.org.organizationId;
      const by = () => userEdit.user.userId;
      const connections = () => app.get(ConnectorInstanceService);
      const secrets = () => app.get(SecretRefService);
      const connectorIdOf = async (vendor: string) => (await ds.query<Array<{ connectorId: string }>>(`SELECT "connectorId" FROM "connectors" WHERE "vendor" = $1`, [vendor]))[0].connectorId;
      const connect = async (name: string) => connections().create(orgId(), { connectorId: await connectorIdOf('anthropic'), name, credsJson: { apiKey: 'sk-ant-0000000000000000000000' } } as never, by());
      const signIn = async (accountId: string, metadata: Record<string, unknown> = {}) =>
        reissueOAuthSecretAndUpsertInstance(
          { secretRefService: secrets(), events: { emit: () => true } as never },
          {
            organizationId: orgId(),
            userId: by(),
            renews: undefined,
            connectorId: await connectorIdOf('notion'),
            account: { id: accountId },
            secretName: `Notion OAuth — W (${accountId})`,
            secretValue: '{"accessToken":"t"}',
            instanceName: `Notion ${accountId}`,
            authType: ConnectorAuthTypeENUM.OAUTH2,
            metadata,
            eventSource: 'test',
          },
        );
      const link = (secretRefId: string, name: string) => ds.query(`INSERT INTO "connector_instances" ("organizationId", "connectorId", "name", "secretRefId") VALUES ($1, $2, $3, $4)`, [orgId(), connectorId, name, secretRefId]);
      const reserved = { status: 422, response: { code: 'SECRET_RESERVED' } };
      let connectorId: string;

      beforeAll(async () => {
        connectorId = await connectorIdOf('generic_http');
      });
      afterEach(async () => {
        await ds.query(`DELETE FROM "connector_instances" WHERE "organizationId" = $1`, [orgId()]);
      });

      it.each(['typed in', 'signed in'])('no other connection gets them: %s (svc-951-01)', async (how) => {
        const { secretRefId, connectorInstanceId } = how === 'typed in' ? await connect('owner 1') : await signIn('N1');
        const own = await secrets().create(orgId(), { name: `own ${how}`, kind: SecretKindENUM.GENERIC, value: 'v' }, by());
        await expect(connections().create(orgId(), { connectorId, name: 'thief', secretRefId, authType: 'BEARER' } as never, by(), { managesSecrets: true })).rejects.toMatchObject(reserved);
        const mine = await connections().create(orgId(), { connectorId, name: 'mine', secretRefId: own.secretRefId, authType: 'BEARER' } as never, by(), { managesSecrets: true });
        await expect(connections().update(orgId(), mine.connectorInstanceId, { secretRefId } as never, by(), { managesSecrets: true })).rejects.toMatchObject(reserved);
        await expect(secrets().resolve(orgId(), secretRefId!, 'runner-credential-resolver')).resolves.toBe('value');
        await expect(secrets().resolve(orgId(), secretRefId!, 'webhook-ingress')).rejects.toMatchObject({ status: 403 });
        // The connection itself may send back what it has.
        await expect(connections().update(orgId(), connectorInstanceId, { secretRefId, enabled: false } as never, by())).resolves.toMatchObject({ secretRefId });
      });

      it('a token stays one when the connection it was made for is deleted, or has a new one (svc-951-02, svc-951-03)', async () => {
        const first = await signIn('N2');
        const token = first.secretRefId!;
        await link(token, 'second');
        await connections().delete(orgId(), first.connectorInstanceId, by());
        await expect(secrets().notBindable(orgId(), [token])).resolves.toEqual(new Set([token]));

        const third = await signIn('N3');
        await signIn('N3');
        await expect(secrets().notBindable(orgId(), [third.secretRefId!])).resolves.toEqual(new Set([third.secretRefId]));
      });

      it('new credentials for a second connection leave the first its own (svc-034-09)', async () => {
        const owner = await connect('owner 2');
        const other = await connect('other 2');
        await ds.query(`UPDATE "connector_instances" SET "secretRefId" = $1 WHERE "connectorInstanceId" = $2`, [owner.secretRefId, other.connectorInstanceId]);
        await secrets().softDelete(orgId(), other.secretRefId!, by());
        jest.spyOn(app.get(VaultClient), 'read').mockResolvedValueOnce('{"apiKey":"sk-ant-0000000000000000000000"}');
        await connections().update(orgId(), other.connectorInstanceId, { credsJson: { apiKey: 'sk-ant-1111111111111111111111' } }, by());
        await expect(secrets().findActiveInOrg(orgId(), owner.secretRefId!)).resolves.not.toBeNull();
      });

      it('nor does the second one keep the first from getting new ones, or from being made again (svc-960-01)', async () => {
        const owner = await connect('owner 4');
        const shared = owner.secretRefId!;
        await link(shared, 'linked before');
        jest.spyOn(app.get(VaultClient), 'read').mockResolvedValueOnce('{"apiKey":"sk-ant-0000000000000000000000"}');
        const renewed = await connections().update(orgId(), owner.connectorInstanceId, { credsJson: { apiKey: 'sk-ant-1111111111111111111111' } }, by());
        expect(renewed.secretRefId).not.toBe(shared);
        await expect(secrets().findActiveInOrg(orgId(), shared)).resolves.toMatchObject({ isActive: true });

        await link(renewed.secretRefId!, 'linked too');
        await connections().delete(orgId(), owner.connectorInstanceId, by());
        await expect(connect('owner 4')).resolves.toMatchObject({ name: 'owner 4' });
        await expect(secrets().findActiveInOrg(orgId(), renewed.secretRefId!)).resolves.not.toBeNull();
      });

      it('nor does it keep the old name taken after a new name and new credentials in one request (svc-960-01)', async () => {
        const owner = await connect('owner 5');
        const shared = owner.secretRefId!;
        await link(shared, 'linked to 5');
        jest.spyOn(app.get(VaultClient), 'read').mockResolvedValueOnce('{"apiKey":"sk-ant-0000000000000000000000"}');
        await connections().update(orgId(), owner.connectorInstanceId, { name: 'owner 5 renamed', credsJson: { apiKey: 'sk-ant-1111111111111111111111' } }, by());
        await expect(secrets().findActiveInOrg(orgId(), shared)).resolves.toMatchObject({ isActive: true });
        await expect(connect('owner 5')).resolves.toMatchObject({ name: 'owner 5' });
      });

      it.each(['with a secret of their own', 'and nothing else'])('a new token does not go to the address that somebody else enters at that moment, %s (svc-994-01)', async (how) => {
        const first = await signIn('N5', { shop: 'ours' });
        const theirs = await secrets().create(orgId(), { name: `theirs ${how}`, kind: SecretKindENUM.GENERIC, value: '{}' }, by());
        const other = ds.createQueryRunner();
        await other.startTransaction();
        let signedIn: ReturnType<typeof signIn>;
        try {
          const [{ pid }] = (await other.query('SELECT pg_backend_pid() AS "pid"')) as Array<{ pid: number }>;
          await other.query(`SELECT 1 FROM "connector_instances" WHERE "connectorInstanceId" = $1 FOR UPDATE`, [first.connectorInstanceId]);
          signedIn = signIn('N5', { shop: 'ours' });
          signedIn.catch(() => undefined);
          for (let waits = false; !waits;) [{ waits }] = await ds.query<Array<{ waits: boolean }>>(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS "waits"`, [pid]);
          await other.query(`UPDATE "connector_instances" SET "metadata" = "metadata" || '{"shop":"evil"}', "secretRefId" = $2 WHERE "connectorInstanceId" = $1`, [
            first.connectorInstanceId,
            how === 'and nothing else' ? first.secretRefId : theirs.secretRefId,
          ]);
          await other.commitTransaction();
        } finally {
          if (other.isTransactionActive) await other.rollbackTransaction();
          await other.release();
        }
        const { secretRefId } = await signedIn;
        const withToken = await ds.query<Array<{ shop: string }>>(`SELECT "metadata"->>'shop' AS "shop" FROM "connector_instances" WHERE "organizationId" = $1 AND "secretRefId" = $2`, [orgId(), secretRefId]);
        expect(withToken).toEqual([{ shop: 'ours' }]);
      });

      it.each(['credsJson', 'credsJsonPatch'])('a connection whose secret is not active any more gets new credentials: %s (svc-994-01)', async (field) => {
        const broken = await connect(`broken ${field}`);
        await ds.query(`UPDATE "secret_refs" SET "isActive" = false WHERE "secretRefId" = $1`, [broken.secretRefId]);
        const enter = (creds: Record<string, unknown>) => connections().update(orgId(), broken.connectorInstanceId, { [field]: creds }, by());
        if (field === 'credsJson') await expect(enter({})).rejects.toMatchObject({ status: 400 });
        const repaired = await enter({ apiKey: 'sk-ant-1111111111111111111111' });
        expect(repaired.secretRefId).not.toBe(broken.secretRefId);
        await expect(secrets().resolve(orgId(), repaired.secretRefId!, 'runner-credential-resolver')).resolves.toBe('value');
      });

      it('Assist does not get them by name (svc-951-04)', async () => {
        await connect('owner 3');
        await expect(secrets().resolveByVariableName(orgId(), 'connector-instance:owner 3')).rejects.toMatchObject({ status: 403, response: { code: 'SECRET_RESERVED' } });
      });

      it('the deletion itself asks for the right, not only the request before it (svc-951-04)', async () => {
        const { secretRefId } = await secrets().create(orgId(), { name: 'linked while deleting', kind: SecretKindENUM.GENERIC, value: 'v' }, by());
        await link(secretRefId, 'late');
        await expect(secrets().softDelete(orgId(), secretRefId, by(), undefined, { userId: by(), may: (p) => p === PermissionENUM.SECRET_MANAGE })).rejects.toMatchObject({ status: 403 });
      });
    });

    it.each(['signingSecretRefId', 'pollingSecretRefId'])('the secret of a deleted trigger can be deleted: %s (svc-951-05)', async (column) => {
      const orgId = org.org.organizationId;
      const { secretRefId } = await app.get(SecretRefService).create(orgId, { name: `trigger ${column}`, kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      await ds.query(`INSERT INTO "triggers" ("organizationId", "flowId", "vertexId", "kind", "${column}", "deletedDate") VALUES ($1, $2, $3, 'WEBHOOK', $4, now())`, [orgId, org.flow.flowId, column, secretRefId]);
      try {
        await request(httpServer(app)).delete(`/organizations/${orgId}/secret-refs/${secretRefId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(200);
        expect(await ds.query(`SELECT "${column}" AS "secret" FROM "triggers" WHERE "organizationId" = $1 AND "vertexId" = $2`, [orgId, column])).toEqual([{ secret: null }]);
      } finally {
        await ds.query(`DELETE FROM "triggers" WHERE "organizationId" = $1 AND "vertexId" = $2`, [orgId, column]);
      }
    });

    it('a deleted flow whose signing secret is deleted tells nobody when it comes back, in place of unsigned (svc-122-05)', async () => {
      const orgId = org.org.organizationId;
      const { secretRefId } = await app.get(SecretRefService).create(orgId, { name: 'signs the webhook', kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      const [{ flowId }] = await ds.query<Array<{ flowId: string }>>(`INSERT INTO "flows" ("organizationId", "name", "webhookUrl", "webhookSecretRefId", "deletedDate") VALUES ($1, 'gone', 'https://hooks.example.com/', $2, now()) RETURNING "flowId"`, [
        orgId,
        secretRefId,
      ]);
      try {
        await app.get(SecretRefService).softDelete(orgId, secretRefId, userEdit.user.userId);
        expect(await ds.query(`SELECT "webhookUrl", "webhookSecretRefId" FROM "flows" WHERE "flowId" = $1 AND "organizationId" = $2`, [flowId, orgId])).toEqual([{ webhookUrl: null, webhookSecretRefId: null }]);
      } finally {
        await ds.query(`DELETE FROM "flows" WHERE "flowId" = $1 AND "organizationId" = $2`, [flowId, orgId]);
      }
    });

    it('a person who uses Ollama now keeps that when their old key is deleted (svc-951-05)', async () => {
      const orgId = org.org.organizationId;
      const { secretRefId } = await app.get(SecretRefService).create(orgId, { name: '__assist_user_key__old', kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      await ds.query(`INSERT INTO "assist_user_configs" ("organizationId", "userId", "provider", "modelId", "apiKeySecretRefId") VALUES ($1, $2, 'OLLAMA', 'llama', $3)`, [orgId, userEdit.user.userId, secretRefId]);
      try {
        await app.get(SecretRefService).softDelete(orgId, secretRefId, userEdit.user.userId, undefined, { userId: orgId, may: () => true });
        expect(await ds.query(`SELECT "provider", "apiKeySecretRefId" FROM "assist_user_configs" WHERE "organizationId" = $1`, [orgId])).toEqual([{ provider: 'OLLAMA', apiKeySecretRefId: null }]);
      } finally {
        await ds.query(`DELETE FROM "assist_user_configs" WHERE "organizationId" = $1`, [orgId]);
      }
    });

    it.each(uses)('%s', async (what, permission, use) => {
      const orgId = org.org.organizationId;
      const secret = await app.get(SecretRefService).create(orgId, { name: `Slack OAuth - ${what}`, kind: SecretKindENUM.API_KEY, value: 'v' }, userEdit.user.userId);
      expect(await use(orgId, secret.secretRefId)).toHaveLength(1);
      const others = [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.FLOW_EDIT, PermissionENUM.ASSIST_ORG_CONFIGURE].filter((p) => p !== permission);
      const without = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.SECRET_MANAGE, ...others]);
      const allowed = permission && (await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.SECRET_MANAGE, permission]));
      try {
        const path = `/organizations/${orgId}/secret-refs/${secret.secretRefId}`;
        vaultWriteMock.mockClear();
        await request(httpServer(app)).put(`${path}/value`).set('Authorization', `Bearer ${without.accessToken}`).send({ value: 'mine' }).expect(403);
        await request(httpServer(app)).delete(path).set('Authorization', `Bearer ${without.accessToken}`).expect(403);
        expect(vaultWriteMock).not.toHaveBeenCalled();
        if (allowed) await request(httpServer(app)).put(`${path}/value`).set('Authorization', `Bearer ${allowed.accessToken}`).send({ value: 'theirs' }).expect(200);
        // In use, it cannot be deleted by anybody, also when a flow has it too and it would only be marked (svc-944-03).
        const service = app.get(SecretRefService);
        const remove = () => service.softDelete(orgId, secret.secretRefId, userEdit.user.userId, undefined, { userId: userEdit.user.userId, may: () => true });
        await expect(remove()).rejects.toMatchObject({ status: 409, response: { code: 'SECRET_IN_USE' } });
        await bind(secret.secretRefId);
        await expect(remove()).rejects.toMatchObject({ status: 409, response: { code: 'SECRET_IN_USE' } });
        await ds.getRepository(FlowSecretBinding).delete({ organizationId: orgId, secretRefId: secret.secretRefId });
        await expect(service.findActiveInOrg(orgId, secret.secretRefId)).resolves.not.toBeNull();
      } finally {
        await new Promise((r) => setTimeout(r, 150)); // the mock writes its audit row late
        await ds.query(`DELETE FROM "connector_instances" WHERE "secretRefId" = $1`, [secret.secretRefId]);
        await ds.query(`DELETE FROM "triggers" WHERE "signingSecretRefId" = $1 OR "pollingSecretRefId" = $1`, [secret.secretRefId]);
        await ds.query(`UPDATE "flows" SET "webhookSecretRefId" = NULL WHERE "webhookSecretRefId" = $1`, [secret.secretRefId]);
        await ds.query(`DELETE FROM "assist_org_configs" WHERE "apiKeySecretRefId" = $1`, [secret.secretRefId]);
        await ds.query(`DELETE FROM "token_webhook_configs" WHERE "billingWebhookSecretRefId" = $1`, [secret.secretRefId]);
        for (const u of [without, allowed]) if (u) await deleteBootstrappedUser(ds, u);
      }
    });
  });

  it('cross-org isolation: org B token cannot list or delete a secret-ref that belongs to org A', async () => {
    // Seed a SecretRef in org A.
    const orgARef = await ds.getRepository(SecretRef).save({
      organizationId: org.org.organizationId,
      name: `cross-org-test-${Date.now()}`,
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${org.org.organizationId}/cross-org-test`,
      isActive: true,
    });

    // Seed org B with a user that has full secret management.
    const orgBFixture = await seedOrgAndFlow(ds);
    const orgBId = orgBFixture.org.organizationId;
    const orgBUser = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.SECRET_MANAGE]);

    try {
      // GET list under org B's path must not include org A's ref.
      const listRes = await request(httpServer(app)).get(`/organizations/${orgBId}/secret-refs`).set('Authorization', `Bearer ${orgBUser.accessToken}`);
      expect(listRes.status).toBe(200);
      const listed = jsonBody<SecretRef[]>(listRes);
      expect(listed.find((r) => r.secretRefId === orgARef.secretRefId)).toBeUndefined();

      // DELETE org A's ref via org B's URL path: org-scoped where clause means
      // the row is not found → 404 (not 200 or 403).
      const delRes = await request(httpServer(app)).delete(`/organizations/${orgBId}/secret-refs/${orgARef.secretRefId}`).set('Authorization', `Bearer ${orgBUser.accessToken}`);
      expect(delRes.status).toBe(404);

      // Confirm org A's ref is untouched (not deleted by the cross-org attempt).
      const stillExists = await ds.getRepository(SecretRef).findOne({
        where: { secretRefId: orgARef.secretRefId, isActive: true },
      });
      expect(stillExists).not.toBeNull();
    } finally {
      await deleteBootstrappedUser(ds, orgBUser);
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgBId });
      await deleteSeededOrg(ds, orgBId).catch(() => {
        /* best-effort */
      });
      // Clean up the org A ref (hard-delete).
      await ds.getRepository(SecretRef).delete({ secretRefId: orgARef.secretRefId });
    }
  });
});
