import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, SecretRef, Trigger, TriggerWithSecretDTO, WebhookDelivery, type FlowGraph } from '@kineticflux/shared-dto';
import { signHmacSha256 } from '@kineticflux/runner';
import { DataSource } from 'typeorm';
import express from 'express';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { FlowWithTriggerSecretsDTO } from '../../src/flows/dto/flowWithTriggerSecrets.dto.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { addVertexToPublishedVersion, deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';

/**
 * End-to-end webhook trigger secret wiring: save → reveal → use → rotate →
 * invalidate-old. Exercises the new PATCH /flows triggerSecrets envelope
 * (FlowController) + the new PATCH /triggers/by-vertex/:vertexId/rotate
 * endpoint (TriggersAdminController), driven through real HTTP routes
 * against a real Postgres + a mock-Vault.
 */
describe('Webhook trigger save/reveal/rotate (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let userEdit: BootstrappedUser;
  let secretByPath: Map<string, string>;

  function makeWebhookGraph(vertexId: string): FlowGraph {
    return {
      nodes: [
        {
          id: vertexId,
          type: 'component',
          position: { x: 0, y: 0 },
          data: {
            componentId: 'generic.webhook_trigger',
            // Opt into HMAC_SHA256 mode — the default trigger config is
            // API_KEY (canvas "Require signed body" toggle off). The suite
            // exercises body-signing, so flip the toggle on every webhook
            // vertex it provisions. See TriggerSyncService#configFromToggle.
            requireSignature: true,
          },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn((path: string, value: string) => {
          secretByPath.set(path, value);
          return Promise.resolve();
        }),
        read: jest.fn((path: string) => Promise.resolve(secretByPath.get(path) ?? '')),
        delete: jest.fn(() => Promise.resolve()),
        // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
        writePolicy: jest.fn(() => Promise.resolve()),
      })
      .compile();

    secretByPath = new Map();
    app = module.createNestApplication();
    app.use(
      express.json({
        limit: '2mb',
        verify: (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer) => {
          req.rawBody = Buffer.from(buf);
        },
      }),
    );
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    org = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.SECRET_MANAGE]);
  }, 60_000);

  afterAll(async () => {
    // Order matters: this suite saves graphs through PATCH which creates new
    // FlowVersion rows authored by userEdit. Drop org-scoped data (which
    // deletes those flow_versions) BEFORE the bootstrapped user, otherwise
    // the user-delete trips an FK from flow_versions.createdByUserId.
    if (org) {
      await ds.getRepository(WebhookDelivery).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(Trigger).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(FlowRun).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(SecretRef).delete({ organizationId: org.org.organizationId });
      await deleteSeededOrg(ds, org.org.organizationId);
    }
    if (userEdit) await deleteBootstrappedUser(ds, userEdit);
    await app.close();
  });

  /**
   * HMAC_SHA256 mode (per configFromToggle when requireSignature=true) now
   * includes `timestampHeader: 'X-Kf-Timestamp'` so the strategy builds a
   * `${tsRaw}.${rawBody}` canonical signed payload (HmacSha256Strategy:45).
   * The timestamp value is the epoch-seconds integer string exactly as sent
   * in the header — the strategy uses the raw string value, not a parsed int.
   *
   * Replay window is 300s (DEFAULT_WEBHOOK_TRIGGER_CONFIG.replayWindowSeconds)
   * so a freshly-generated epoch-seconds value always passes.
   *
   * @param secret  - the plaintext signing secret
   * @param body    - the raw request body string (will be sent verbatim)
   * @param tsEpochSec - epoch-seconds integer string sent in X-Kf-Timestamp
   */
  function signBody(secret: string, body: string, tsEpochSec: string): string {
    // Mirror HmacSha256Strategy line 45:
    //   signedPayload = Buffer.concat([Buffer.from(`${tsRaw}.`, 'utf8'), args.rawBody]);
    const signedPayload = Buffer.concat([Buffer.from(`${tsEpochSec}.`, 'utf8'), Buffer.from(body, 'utf8')]);
    return signHmacSha256({ secret, body: signedPayload });
  }

  it('save reveals secret; signed request enqueues; rotate invalidates old', async () => {
    const vertexId = `wh-${Date.now()}-1`;
    const graph = makeWebhookGraph(vertexId);

    // 1. PATCH /flows with a webhook vertex — triggerSecrets returned once.
    const saveRes = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: graph }).expect(200);

    const saveBody = jsonBody<FlowWithTriggerSecretsDTO>(saveRes);
    expect(saveBody.triggerSecrets).toBeDefined();
    const secret1 = saveBody.triggerSecrets![vertexId].signingSecret!;
    expect(secret1).toMatch(/^[0-9a-f]{64}$/);

    // 2. Resolve triggerId via list endpoint.
    const listRes = await request(httpServer(app)).get(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(200);
    const trigger = jsonBody<Trigger[]>(listRes).find((t) => t.vertexId === vertexId);
    expect(trigger).toBeDefined();
    const triggerId = trigger!.triggerId;

    // 2b. Bring the new webhook vertex into the published version so the
    // bug-#19 publish-gate accepts the upcoming POSTs. The PATCH above only
    // updates the draft; in production users would click Publish, but this
    // test does not have FLOW_PUBLISH permission and is exercising the
    // signing-secret flow, not the publish flow.
    await addVertexToPublishedVersion(ds, org.flow.flowId, { id: vertexId });

    // 3. POST signed with secret1 → 202.
    // Each request gets a fresh epoch-seconds timestamp to satisfy the
    // X-Kf-Timestamp requirement added by W10 / configFromToggle(true).
    const body1 = JSON.stringify({ hello: 'world' });
    const ts1 = String(Math.floor(Date.now() / 1000));
    await request(httpServer(app))
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Timestamp', ts1)
      .set('X-Kf-Signature', signBody(secret1, body1, ts1))
      .send(body1)
      .expect(202);

    // 4. Rotate via by-vertex endpoint.
    const rotateRes = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/${vertexId}/rotate`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(200);
    const secret2 = jsonBody<TriggerWithSecretDTO>(rotateRes).signingSecret!;
    expect(secret2).toMatch(/^[0-9a-f]{64}$/);
    expect(secret2).not.toBe(secret1);

    // 5. POST signed with secret1 (old) → 401.
    // Provide a valid timestamp so the rejection is on SIGNATURE_INVALID
    // (wrong secret), not REPLAY_WINDOW_EXPIRED or missing timestamp —
    // the test is asserting that old secrets are invalidated after rotate.
    const body2 = JSON.stringify({ post: 'rotate' });
    const ts2 = String(Math.floor(Date.now() / 1000));
    await request(httpServer(app))
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Timestamp', ts2)
      .set('X-Kf-Signature', signBody(secret1, body2, ts2))
      .send(body2)
      .expect(401);

    // 6. POST signed with secret2 (new) → 202.
    const ts3 = String(Math.floor(Date.now() / 1000));
    await request(httpServer(app))
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Timestamp', ts3)
      .set('X-Kf-Signature', signBody(secret2, body2, ts3))
      .send(body2)
      .expect(202);
  });

  it('second save with same graph returns no new secrets', async () => {
    const vertexId = `wh-${Date.now()}-2`;
    const graph = makeWebhookGraph(vertexId);

    const first = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: graph }).expect(200);
    expect(jsonBody<FlowWithTriggerSecretsDTO>(first).triggerSecrets?.[vertexId].signingSecret).toMatch(/^[0-9a-f]{64}$/);

    const second = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: graph }).expect(200);
    expect(jsonBody<FlowWithTriggerSecretsDTO>(second).triggerSecrets).toBeUndefined();
  });

  it('save that removes the webhook vertex soft-deletes the trigger row', async () => {
    const vertexId = `wh-${Date.now()}-3`;
    const graph = makeWebhookGraph(vertexId);

    const saveRes = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: graph }).expect(200);
    expect(jsonBody<FlowWithTriggerSecretsDTO>(saveRes).triggerSecrets?.[vertexId].signingSecret).toMatch(/^[0-9a-f]{64}$/);

    // Remove the vertex.
    await request(httpServer(app))
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } })
      .expect(200);

    // Trigger row should be soft-deleted (enabled=false).
    const row = await ds.getRepository(Trigger).findOneOrFail({
      where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, vertexId },
    });
    expect(row.enabled).toBe(false);
  });

  it('rotate-by-vertex 404s when no trigger exists for the vertex', async () => {
    await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/does-not-exist/rotate`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(404);
  });
});
