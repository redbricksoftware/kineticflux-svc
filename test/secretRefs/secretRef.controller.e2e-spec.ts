import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Flow, FlowSecretBinding, FlowVersion, PermissionENUM, SecretAccessActionENUM, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { VaultClient, type AccessContext } from '../../src/secretRefs/services/vault.client.js';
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
        // What the database keeps because it is in use is a conflict, not an error of svc.
        if (what === 'an OAuth connection') await request(httpServer(app)).delete(path).set('Authorization', `Bearer ${allowed!.accessToken}`).expect(409);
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
