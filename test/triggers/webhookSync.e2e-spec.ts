import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, SecretRef, Trigger, WebhookDelivery, type FlowGraph } from '@kineticflux/shared-dto';
import { signHmacSha256 } from '@kineticflux/runner';
import { DataSource } from 'typeorm';
import express from 'express';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { GlobalExceptionFilter } from '../../src/exception.filter';
import { VaultClient } from '../../src/secretRefs/services/vault.client';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures';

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
          data: { componentId: 'generic.webhook_trigger' },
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
      })
      .compile();

    secretByPath = new Map();
    app = module.createNestApplication();
    app.use(
      express.json({
        limit: '2mb',
        verify: (req: { rawBody?: Buffer }, _res: unknown, buf: Buffer) => {
          req.rawBody = Buffer.from(buf);
        },
      }),
    );
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    org = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(
      ds,
      org.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.SECRET_MANAGE],
    );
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
   * The default WebhookTriggerConfig that TriggerSyncService applies on
   * create requires a timestamp header in the signed payload — `<ts>.<body>`
   * is the canonical signed form. Helper consolidates that so each step
   * builds the signature consistently.
   */
  function signWithTimestamp(secret: string, body: string): { sig: string; ts: string } {
    const ts = new Date().toISOString();
    const signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), Buffer.from(body, 'utf8')]);
    return { sig: signHmacSha256({ secret, body: signed }), ts };
  }

  it('save reveals secret; signed request enqueues; rotate invalidates old', async () => {
    const vertexId = `wh-${Date.now()}-1`;
    const graph = makeWebhookGraph(vertexId);

    // 1. PATCH /flows with a webhook vertex — triggerSecrets returned once.
    const saveRes = await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ data: graph })
      .expect(200);

    expect(saveRes.body.triggerSecrets).toBeDefined();
    const secret1: string = saveRes.body.triggerSecrets[vertexId];
    expect(secret1).toMatch(/^[0-9a-f]{64}$/);

    // 2. Resolve triggerId via list endpoint.
    const listRes = await request(app.getHttpServer())
      .get(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .expect(200);
    const trigger = (listRes.body as Array<{ vertexId: string; triggerId: string }>).find((t) => t.vertexId === vertexId);
    expect(trigger).toBeDefined();
    const triggerId = trigger!.triggerId;

    // 3. POST signed with secret1 → 202.
    const body1 = JSON.stringify({ hello: 'world' });
    const { sig: sig1, ts: ts1 } = signWithTimestamp(secret1, body1);
    await request(app.getHttpServer())
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Signature', sig1)
      .set('X-Kf-Timestamp', ts1)
      .send(body1)
      .expect(202);

    // 4. Rotate via by-vertex endpoint.
    const rotateRes = await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/${vertexId}/rotate`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .expect(200);
    const secret2: string = rotateRes.body.signingSecret;
    expect(secret2).toMatch(/^[0-9a-f]{64}$/);
    expect(secret2).not.toBe(secret1);

    // 5. POST signed with secret1 (old) → 401.
    const body2 = JSON.stringify({ post: 'rotate' });
    const { sig: sigOld, ts: tsOld } = signWithTimestamp(secret1, body2);
    await request(app.getHttpServer())
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Signature', sigOld)
      .set('X-Kf-Timestamp', tsOld)
      .send(body2)
      .expect(401);

    // 6. POST signed with secret2 (new) → 202.
    const { sig: sigNew, ts: tsNew } = signWithTimestamp(secret2, body2);
    await request(app.getHttpServer())
      .post(`/webhooks/${org.flow.flowId}/${triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Signature', sigNew)
      .set('X-Kf-Timestamp', tsNew)
      .send(body2)
      .expect(202);
  });

  it('second save with same graph returns no new secrets', async () => {
    const vertexId = `wh-${Date.now()}-2`;
    const graph = makeWebhookGraph(vertexId);

    const first = await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ data: graph })
      .expect(200);
    expect(first.body.triggerSecrets?.[vertexId]).toMatch(/^[0-9a-f]{64}$/);

    const second = await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ data: graph })
      .expect(200);
    expect(second.body.triggerSecrets).toBeUndefined();
  });

  it('save that removes the webhook vertex soft-deletes the trigger row', async () => {
    const vertexId = `wh-${Date.now()}-3`;
    const graph = makeWebhookGraph(vertexId);

    const saveRes = await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ data: graph })
      .expect(200);
    expect(saveRes.body.triggerSecrets?.[vertexId]).toMatch(/^[0-9a-f]{64}$/);

    // Remove the vertex.
    await request(app.getHttpServer())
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
    await request(app.getHttpServer())
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/does-not-exist/rotate`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .expect(404);
  });
});
