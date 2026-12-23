import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { Redis } from 'ioredis';
import express from 'express';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { FlowRun, type FlowGraph, FlowRunKindENUM, PermissionENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretRef, Trigger, TriggerKindENUM, WebhookDelivery, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service.js';
import { WEBHOOK_POLL_RATE_LIMIT_PER_MIN } from '../../src/triggers/guards/webhook-poll-rate-limit.guard.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { addVertexToPublishedVersion, deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';
import { jsonBody, httpServer } from '../helpers/http.js';

// ─── Response body shapes ────────────────────────────────────────────────────
interface TriggerCreateBody {
  triggerId: string;
  signingSecret: string;
  pollingSecret: string;
}
interface RunStatusBody {
  flowRunId: string;
  flowId: string;
  triggerId: string;
  status: RunStatusENUM;
  enqueuedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  result: unknown;
  error: unknown;
  links: { self: string };
}
interface PollErrorBody {
  error: string;
}

/**
 * E2e suite for GET /webhooks/:flowId/:triggerId/runs/:flowRunId
 *
 * Covers:
 *  1. QUEUED status — Cache-Control: no-store, Retry-After: 2, correct shape.
 *  2. RUNNING status — same headers.
 *  3. SUCCEEDED status — result pass-through, durationMs computed, no Retry-After.
 *  4. FAILED status — error pass-through, no result.
 *  5. Cross-trigger isolation — trigger A's key cannot read trigger B's run → 404.
 *  6. Cross-flow isolation — wrong flowId → 404.
 *  7. Missing X-Api-Key → 401 with error: 'missing_api_key'.
 *  8. Rate limit cap — pre-fill Redis counter to cap, next request → 429.
 *  9. SEV-M REGRESSION — signing secret as X-Api-Key on polling endpoint → 401 invalid_api_key.
 * 10. Rotation — rotate polling key via PATCH; old key 401s, new key 200s.
 *
 * No real worker is spawned. FlowRun rows are inserted directly via the
 * DataSource to simulate lifecycle states without executing the flow.
 *
 * NOTE: All polling requests use the POLLING key (res.body.pollingSecret), not
 * the signing secret. The guard (WebhookPollApiKeyGuard) was flipped in Phase 1a
 * to authenticate against pollingSecretRefId — using the signing secret now 401s
 * with error: 'invalid_api_key'. The SEV-M regression test (test #9) explicitly
 * asserts this boundary.
 */
describe('Webhook run-status polling (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let redis: Redis;
  let org: SeededFixture;
  let orgB: SeededFixture;
  let userEdit: BootstrappedUser;
  let secretByPath: Map<string, string>;

  // Helpers for creating triggers and runs
  async function createTrigger(fixture: SeededFixture, user: BootstrappedUser): Promise<{ triggerId: string; vertexId: string; signingSecret: string; pollingSecret: string }> {
    const vertexId = `v-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/flows/${fixture.flow.flowId}/triggers`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        vertexId,
        kind: TriggerKindENUM.WEBHOOK,
        name: 'e2e-poll-trigger',
        config: {
          signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
          signatureHeader: 'X-Kf-Signature',
          timestampHeader: null,
          replayWindowSeconds: 300,
          maxBodyBytes: 1_048_576,
          vendor: 'generic',
        },
      })
      .expect(201);
    const body = jsonBody<TriggerCreateBody>(res);
    // Bug-#19 publish gate: webhook ingress now rejects any trigger whose
    // vertex is not in the published FlowVersion's graph. Patch the published
    // version directly so subsequent fireWebhook() calls hit the happy path.
    await addVertexToPublishedVersion(ds, fixture.flow.flowId, { id: vertexId });
    return {
      triggerId: body.triggerId,
      vertexId,
      signingSecret: body.signingSecret,
      pollingSecret: body.pollingSecret,
    };
  }

  /**
   * Directly inserts a FlowRun row at the given status. Use this instead of
   * fireWebhook + forceRunStatus for terminal-state tests (SUCCEEDED, FAILED)
   * to avoid races where a real worker on the same machine picks up the BullMQ
   * job and overwrites the status before the poll assertion.
   *
   * The row is inserted via the write DataSource connection so it is immediately
   * visible to subsequent reads.
   */
  async function seedFlowRun(fixture: SeededFixture, trigger: { triggerId: string }, status: RunStatusENUM, extra: Partial<FlowRun> = {}): Promise<string> {
    const repo = ds.getRepository(FlowRun);
    const emptyGraph: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const row = repo.create({
      organizationId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      triggerId: trigger.triggerId,
      status,
      triggeredBy: RunTriggerENUM.WEBHOOK,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      kind: FlowRunKindENUM.FULL,
      targetVertexId: null,
      parentFlowRunId: null,
      actorUserId: null,
      inputs: {},
      flowSnapshot: emptyGraph,
      result: null,
      error: null,
      vertexConfigHashes: null,
      seedOutputs: null,
      attempt: 1,
      maxRetries: 1,
      autoRetry: false,
      timeoutSeconds: null,
      workerId: null,
      startedAt: null,
      finishedAt: null,
      ...extra,
    });
    const saved = await repo.save(row);
    return saved.flowRunId;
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
    // Mirror main.ts so rawBody is preserved for HMAC signature checks.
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
    redis = module.get<Redis>(IB_REDIS_CLIENT);

    org = await seedOrgAndFlow(ds);
    orgB = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.SECRET_MANAGE]);
  }, 60_000);

  afterAll(async () => {
    if (userEdit) await deleteBootstrappedUser(ds, userEdit);
    if (org) {
      await ds.getRepository(WebhookDelivery).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(Trigger).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(FlowRun).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(SecretRef).delete({ organizationId: org.org.organizationId });
      await deleteSeededOrg(ds, org.org.organizationId);
    }
    if (orgB) {
      await ds.getRepository(WebhookDelivery).delete({ organizationId: orgB.org.organizationId });
      await ds.getRepository(Trigger).delete({ organizationId: orgB.org.organizationId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgB.org.organizationId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgB.org.organizationId });
      await deleteSeededOrg(ds, orgB.org.organizationId);
    }
    await app.close();
  });

  it('QUEUED run returns 200 with status QUEUED, Cache-Control: no-store, and Retry-After: 2', async () => {
    const trigger = await createTrigger(org, userEdit);
    // Use seedFlowRun (direct insert) to avoid the race where a real BullMQ
    // worker on the same Redis instance picks up the job and moves it to a
    // terminal status before our poll assertion.
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);

    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(200);

    const body = jsonBody<RunStatusBody>(res);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBe('2');
    expect(body.flowRunId).toBe(flowRunId);
    expect(body.flowId).toBe(org.flow.flowId);
    expect(body.triggerId).toBe(trigger.triggerId);
    expect(body.status).toBe(RunStatusENUM.QUEUED);
    expect(body.enqueuedAt).toBeTruthy();
    expect(body.startedAt).toBeNull();
    expect(body.finishedAt).toBeNull();
    expect(body.durationMs).toBeNull();
    expect(body.links.self).toBe(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`);
  });

  it('RUNNING run returns Retry-After: 2', async () => {
    const trigger = await createTrigger(org, userEdit);
    // Use seedFlowRun (direct insert) to avoid BullMQ worker race.
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.RUNNING, { startedAt: new Date() });

    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBe('2');
    expect(jsonBody<RunStatusBody>(res).status).toBe(RunStatusENUM.RUNNING);
  });

  it('SUCCEEDED run passes through result, computes durationMs, and omits Retry-After', async () => {
    const trigger = await createTrigger(org, userEdit);
    const startedAt = new Date(Date.now() - 2500);
    const finishedAt = new Date();
    // Use seedFlowRun (direct insert) to avoid the race where a BullMQ worker
    // picks up the fireWebhook-enqueued job and overwrites forceRunStatus.
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.SUCCEEDED, {
      startedAt,
      finishedAt,
      result: { outputs: { v1: { value: 'done' } } },
    });

    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(200);

    const body = jsonBody<RunStatusBody>(res);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(body.status).toBe(RunStatusENUM.SUCCEEDED);
    expect(body.result).toEqual({ outputs: { v1: { value: 'done' } } });
    expect(body.error).toBeNull();
    expect(typeof body.durationMs).toBe('number');
    expect(body.durationMs).toBeGreaterThan(0);
    expect(body.finishedAt).toBeTruthy();
    expect(body.startedAt).toBeTruthy();
  });

  it('FAILED run echoes error not result, and omits Retry-After', async () => {
    const trigger = await createTrigger(org, userEdit);
    // Use seedFlowRun (direct insert) to avoid the race where a BullMQ worker
    // picks up the fireWebhook-enqueued job and overwrites forceRunStatus.
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.FAILED, {
      startedAt: new Date(Date.now() - 1000),
      finishedAt: new Date(),
      error: { code: 'COMPONENT_ERROR', message: 'Something went wrong' },
      result: null,
    });

    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(200);

    const body = jsonBody<RunStatusBody>(res);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(body.status).toBe(RunStatusENUM.FAILED);
    expect(body.error).toEqual({ code: 'COMPONENT_ERROR', message: 'Something went wrong' });
    expect(body.result).toBeNull();
  });

  it('cross-trigger isolation: trigger A key cannot read trigger B run → 404', async () => {
    const triggerA = await createTrigger(org, userEdit);
    const triggerB = await createTrigger(org, userEdit);
    // Seed a run directly for trigger B to avoid BullMQ worker race.
    const flowRunIdB = await seedFlowRun(org, triggerB, RunStatusENUM.QUEUED);

    // Attempt to read trigger B's run using trigger A's polling key (supplying A's triggerId in URL).
    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${triggerA.triggerId}/runs/${flowRunIdB}`).set('X-Api-Key', triggerA.pollingSecret).expect(404);

    expect(jsonBody<PollErrorBody>(res).error).toBe('not_found');
  });

  it('cross-flow isolation: wrong flowId in URL → 404', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);

    // Use a random valid-looking UUID that is NOT the flow's flowId.
    const wrongFlowId = '00000000-0000-4000-8000-000000000001';
    const res = await request(httpServer(app)).get(`/webhooks/${wrongFlowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(404);

    // The guard looks up trigger by (triggerId, flowId). With wrong flowId the
    // trigger row is not found, so the guard returns 404 not_found before the
    // run lookup even happens.
    expect(jsonBody<PollErrorBody>(res).error).toBe('not_found');
  });

  it('missing X-Api-Key header returns 401 with error: missing_api_key', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);

    const res = await request(httpServer(app))
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      // No X-Api-Key header
      .expect(401);

    expect(jsonBody<PollErrorBody>(res).error).toBe('missing_api_key');
  });

  it('rate limit: pre-filling Redis counter to cap causes the next request to return 429', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);

    // Pre-set the Redis rate limit key to the cap so that the next INCR
    // pushes it over.
    const key = `kf:whpoll:trigger:${trigger.triggerId}:rl`;
    await redis.set(key, WEBHOOK_POLL_RATE_LIMIT_PER_MIN, 'EX', 60);

    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.pollingSecret).expect(429);

    expect(jsonBody<PollErrorBody>(res).error).toBe('too_many_requests');

    // Clean up so other tests aren't affected.
    await redis.del(key);
  });

  /**
   * SEV-M REGRESSION — the signing secret MUST NOT authenticate the polling
   * endpoint. Prior to the trigger-polling-api-key spec, the guard used
   * signingSecretRefId; an attacker reading the signing secret from proxy logs
   * could poll run status. The guard now uses pollingSecretRefId exclusively.
   */
  it('SEV-M REGRESSION — signing secret as X-Api-Key on polling endpoint returns 401 invalid_api_key', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);

    // Deliberately use signingSecret instead of pollingSecret — must be rejected.
    const res = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', trigger.signingSecret).expect(401);

    expect(jsonBody<PollErrorBody>(res).error).toBe('invalid_api_key');
  });

  /**
   * Rotation test — rotate the polling key via the REST endpoint, then verify
   * the old key 401s and the new key 200s.
   *
   * Uses userEdit (FLOW_EDIT permission) for the rotate PATCH, which is the
   * same bootstrapped user as the trigger creation above.
   */
  it('rotating the polling key makes the old key 401 and the new key 200', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await seedFlowRun(org, trigger, RunStatusENUM.QUEUED);
    const oldPollingKey = trigger.pollingSecret;

    // Confirm the old polling key works before rotation.
    await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', oldPollingKey).expect(200);

    // Rotate the polling key via the REST endpoint.
    const rotateRes = await request(httpServer(app))
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/${trigger.vertexId}/rotate`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({ target: 'polling' })
      .expect(200);

    const newPollingKey: string = jsonBody<TriggerCreateBody>(rotateRes).pollingSecret;
    expect(newPollingKey).toBeTruthy();
    expect(newPollingKey).not.toBe(oldPollingKey);

    // Old key must now 401.
    const oldKeyRes = await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', oldPollingKey).expect(401);
    expect(jsonBody<PollErrorBody>(oldKeyRes).error).toBe('invalid_api_key');

    // New key must succeed.
    await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`).set('X-Api-Key', newPollingKey).expect(200);
  });
});
