import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { AssistMessageRoleENUM, Flow, PermissionENUM, RoleENUM, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import type { AssistToolContext } from '../src/assist/tools/types.js';
import { SecretRefService } from '../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures.js';

/** POST /assist/secrets/from-form response. */
interface FromFormResult {
  variableName: string;
}

/**
 * Targeted coverage for `POST /assist/secrets/from-form`. Validates the
 * security envelope AND replay protection:
 *  1. Happy path — `variableName` is returned, a SecretRef row exists, and
 *     the response body never echoes the plaintext.
 *  2. Replay attempt — submitting the same (messageId, callId) twice → 409.
 *  3. Cross-org messageId (messageId from org A used by org B actor) → 404.
 *  4. Cross-flow messageId (messageId from flow A used against flow B, same org) → 404.
 *  5. Non-existent callId for that messageId → 404.
 *  6. fieldName not in the form descriptor → 400.
 *  7. fieldName exists but is kind 'text' (not secret) → 400.
 *  8. Malformed (non-UUID) messageId rejected by DTO validator → 400.
 */
describe('Assist secrets-from-form (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let fixture: SeededFixture;
  let user: BootstrappedUser;
  let vaultWriteMock: jest.Mock<Promise<void>, Parameters<VaultClient['write']>>;

  // Seeded state reused across tests
  let conversationId: string;
  let messageId: string;
  const callId = randomUUID();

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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    const vault = module.get<VaultClient, { write: jest.Mock<Promise<void>, Parameters<VaultClient['write']>> }>(VaultClient);
    vaultWriteMock = vault.write;

    fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    user = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    // Seed a real AssistConversation + AssistMessage with a form-prompt block
    // so the replay-protection path has something to validate against.
    conversationId = randomUUID();
    messageId = randomUUID();
    await ds.getRepository(AssistConversation).save({
      id: conversationId,
      organizationId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      createdByUserId: user.user.userId,
      greeted: false,
      archived: false,
    } as AssistConversation);
    await ds.getRepository(AssistMessage).save({
      id: messageId,
      conversationId,
      organizationId: fixture.org.organizationId,
      role: AssistMessageRoleENUM.ASSISTANT,
      blocks: [
        {
          kind: 'form-prompt',
          callId,
          form: {
            fields: [
              { name: 'apiKey', label: 'API Key', kind: 'secret', required: true },
              { name: 'username', label: 'Username', kind: 'text', required: false },
            ],
          },
        },
      ],
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    } as AssistMessage);
  }, 60_000);

  afterAll(async () => {
    if (user) await deleteBootstrappedUser(ds, user);
    if (fixture) {
      await ds.getRepository(AssistMessage).delete({ organizationId: fixture.org.organizationId });
      await ds.getRepository(AssistConversation).delete({ organizationId: fixture.org.organizationId });
      await deleteSeededOrg(ds, fixture.org.organizationId);
    }
    await app.close();
  });

  beforeEach(() => {
    vaultWriteMock?.mockClear();
  });

  it('happy path: returns { variableName } only and persists an encrypted SecretRef', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;
    const secret = 'sk_' + 'live_THIS_MUST_NOT_BE_ECHOED_IN_RESPONSE_xyz';

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId,
      callId,
      fieldName: 'apiKey',
      secretValue: secret,
      displayName: 'stripe',
    });

    expect(res.status).toBe(201);
    const body = jsonBody<FromFormResult>(res);
    // Response body must contain ONLY the variableName — no plaintext echo.
    expect(Object.keys(body).sort()).toEqual(['variableName']);
    const variableName = body.variableName;
    expect(variableName).toMatch(/^KF_VAR_/);

    // For a connection, Assist uses it for the person who typed it, and other secrets only with SECRET_MANAGE (svc-994-01).
    type BuildContext = (...args: unknown[]) => AssistToolContext;
    const assist = app.get<unknown>(AssistService) as { buildToolContext: BuildContext };
    const contextOf = (userId: string, permissions: PermissionENUM[] = [], conversation = conversationId) =>
      assist.buildToolContext(orgId, userId, flowId, conversation, messageId, undefined, { emit: jest.fn() }, undefined, undefined, undefined, [{ organizationId: orgId, permissions }]);
    const me = user.user.userId;
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(true);
    await expect(contextOf(me).maySendSecret!('KF_VAR_of_a_colleague')).resolves.toBe(false);
    await expect(contextOf(randomUUID()).maySendSecret!(variableName)).resolves.toBe(false);
    await expect(contextOf(me, [], randomUUID()).maySendSecret!(variableName)).resolves.toBe(false);
    await expect(contextOf(randomUUID(), [PermissionENUM.SECRET_MANAGE]).maySendSecret!('KF_VAR_of_a_colleague')).resolves.toBe(true);
    // Plaintext must not appear in any serialized form of the response.
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(res.text).not.toContain(secret);

    // Vault was called with the plaintext (proving the encryption path was
    // exercised) and the SecretRef row exists in this org.
    expect(vaultWriteMock).toHaveBeenCalledTimes(1);
    expect(vaultWriteMock.mock.calls[0][1]).toBe(secret);

    const refs = await ds.getRepository(SecretRef).find({ where: { organizationId: orgId, name: variableName } });
    expect(refs.length).toBe(1);
    expect(refs[0].isActive).toBe(true);
    // The DB row must NEVER store the plaintext.
    expect(JSON.stringify(refs[0])).not.toContain(secret);

    // Who typed a value knows that one, not what a manager stores under the same name later (svc-1003-01).
    const secrets = app.get(SecretRefService);
    const manager = { userId: randomUUID(), may: () => true };
    await secrets.setValue(orgId, refs[0].secretRefId, 'the-value-of-a-manager', manager);
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(false);

    await ds.query(`UPDATE "secret_refs" SET "valueVersion" = 0 WHERE "secretRefId" = $1`, [refs[0].secretRefId]);
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(true);
    // Deleted, but kept because a flow has it.
    const setActive = (isActive: boolean) => ds.getRepository(SecretRef).update({ secretRefId: refs[0].secretRefId, organizationId: orgId }, { isActive });
    await setActive(false);
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(false);
    await setActive(true);
    await secrets.softDelete(orgId, refs[0].secretRefId, manager.userId);
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(false);
    await secrets.create(orgId, { name: variableName, kind: SecretKindENUM.GENERIC, value: 'another-one-of-a-manager' }, manager.userId);
    await expect(contextOf(me).maySendSecret!(variableName)).resolves.toBe(false);
  });

  it('replay attempt: submitting the same (messageId, callId) a second time → 409', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    // Seed a fresh conversation+message so the replay test is isolated from
    // the happy-path test (which already consumed the shared callId). The
    // assist_conversations_active_per_flow unique index allows only one
    // archived=false row per (orgId, flowId), so archive the prior conversation
    // first.
    await ds.getRepository(AssistConversation).update({ organizationId: orgId, flowId, archived: false }, { archived: true });

    const replayConvId = randomUUID();
    const replayMsgId = randomUUID();
    const replayCallId = randomUUID();

    await ds.getRepository(AssistConversation).save({
      id: replayConvId,
      organizationId: orgId,
      flowId,
      createdByUserId: user.user.userId,
      greeted: false,
      archived: false,
    } as AssistConversation);

    // Message starts with form-prompt + already-submitted form-submission (replay state).
    // svc-37-F2 (ef3b164e, 2026-07-01): the replay guard is now keyed on
    // (callId, fieldName) AND inspects the stored value — a resubmit that finds
    // a RECOVERABLE variableName ref returns it idempotently (200), not 409.
    // Only the legacy '[redacted]' placeholder (written before that change, no
    // recoverable ref) still 409s. Seed that legacy shape here to keep exercising
    // the 409 path this test asserts.
    await ds.getRepository(AssistMessage).save({
      id: replayMsgId,
      conversationId: replayConvId,
      organizationId: orgId,
      role: AssistMessageRoleENUM.ASSISTANT,
      blocks: [
        { kind: 'form-prompt', callId: replayCallId, form: { fields: [{ name: 'tok', label: 'Token', kind: 'secret' }] } },
        { kind: 'form-submission', callId: replayCallId, values: { tok: '[redacted]' } },
      ],
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    } as AssistMessage);

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId: replayMsgId,
      callId: replayCallId,
      fieldName: 'tok',
      secretValue: 'any-secret',
    });

    expect(res.status).toBe(409);
  });

  it('cross-org messageId: messageId belonging to org A used by org B actor → 404', async () => {
    // Use a valid UUID that simply doesn't exist in the actor's org
    const foreignMessageId = randomUUID();
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId: foreignMessageId,
      callId: randomUUID(),
      fieldName: 'apiKey',
      secretValue: 'secret',
    });

    expect(res.status).toBe(404);
  });

  it('cross-flow messageId: messageId from flow A used against flow B (same org) → 404', async () => {
    // Seed a second flow directly in the same org so no extra org teardown needed.
    const secondFlowId = randomUUID();
    await ds.getRepository(Flow).save({
      flowId: secondFlowId,
      organizationId: fixture.org.organizationId,
      name: 'second-flow-for-replay-test',
      isActive: true,
    } as never);

    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/flows/${secondFlowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId, // messageId belongs to fixture.flow, not secondFlowId
      callId,
      fieldName: 'apiKey',
      secretValue: 'secret',
    });

    expect(res.status).toBe(404);
  });

  it('non-existent callId for that messageId → 404', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId,
      callId: randomUUID(), // valid UUID but not matching any form-prompt block
      fieldName: 'apiKey',
      secretValue: 'secret',
    });

    expect(res.status).toBe(404);
  });

  it('fieldName not in the form descriptor → 400', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId,
      callId,
      fieldName: 'nonExistentField',
      secretValue: 'secret',
    });

    expect(res.status).toBe(400);
  });

  it('fieldName exists but is kind "text" (not secret) → 400', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId,
      callId,
      fieldName: 'username', // 'username' is kind: 'text' in the seeded form-prompt
      secretValue: 'secret',
    });

    expect(res.status).toBe(400);
  });

  it('rejects malformed messageId with 400 (UUID validation guard)', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${user.accessToken}`).send({
      messageId: 'not-a-uuid',
      callId: randomUUID(),
      fieldName: 'apiKey',
      secretValue: 'plaintext',
    });

    expect(res.status).toBe(400);
  });
});
