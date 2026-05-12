import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type Redis from 'ioredis';
import express from 'express';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { FlowRun, PermissionENUM, RunStatusENUM, RunTriggerENUM, SecretRef, Trigger, TriggerKindENUM, WebhookDelivery, SignatureStrategyENUM } from '@kineticflux/shared-dto';
import { signHmacSha256 } from '@kineticflux/runner';
import { AppModule } from '../../src/app.module';
import { GlobalExceptionFilter } from '../../src/exception.filter';
import { VaultClient } from '../../src/secretRefs/services/vault.client';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service';
import { WEBHOOK_POLL_RATE_LIMIT_PER_MIN } from '../../src/triggers/guards/webhook-poll-rate-limit.guard';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures';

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
 *
 * No real worker is spawned. FlowRun rows are inserted directly via the
 * DataSource to simulate lifecycle states without executing the flow.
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
  async function createTrigger(fixture: SeededFixture, user: BootstrappedUser): Promise<{ triggerId: string; vertexId: string; signingSecret: string }> {
    const vertexId = `v-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const res = await request(app.getHttpServer())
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
    return { triggerId: res.body.triggerId, vertexId, signingSecret: res.body.signingSecret };
  }

  async function fireWebhook(fixture: SeededFixture, trigger: { triggerId: string; signingSecret: string }): Promise<string> {
    const body = JSON.stringify({ hello: 'world' });
    const sig = signHmacSha256({ secret: trigger.signingSecret, body: Buffer.from(body, 'utf8') });
    const res = await request(app.getHttpServer())
      .post(`/webhooks/${fixture.flow.flowId}/${trigger.triggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Signature', sig)
      .send(body)
      .expect(202);
    return res.body.flowRunId as string;
  }

  async function forceRunStatus(flowRunId: string, status: RunStatusENUM, extra: Partial<FlowRun> = {}): Promise<void> {
    const updates: Record<string, unknown> = { status, ...extra };
    await ds.getRepository(FlowRun).update({ flowRunId }, updates as any);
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
    // Mirror main.ts so rawBody is preserved for HMAC signature checks.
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
    const flowRunId = await fireWebhook(org, trigger);
    // Ensure the run stays QUEUED for this test (no worker running).
    await forceRunStatus(flowRunId, RunStatusENUM.QUEUED);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body.flowRunId).toBe(flowRunId);
    expect(res.body.flowId).toBe(org.flow.flowId);
    expect(res.body.triggerId).toBe(trigger.triggerId);
    expect(res.body.status).toBe(RunStatusENUM.QUEUED);
    expect(res.body.enqueuedAt).toBeTruthy();
    expect(res.body.startedAt).toBeNull();
    expect(res.body.finishedAt).toBeNull();
    expect(res.body.durationMs).toBeNull();
    expect(res.body.links.self).toBe(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`);
  });

  it('RUNNING run returns Retry-After: 2', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);
    await forceRunStatus(flowRunId, RunStatusENUM.RUNNING, { startedAt: new Date() } as any);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body.status).toBe(RunStatusENUM.RUNNING);
  });

  it('SUCCEEDED run passes through result, computes durationMs, and omits Retry-After', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);
    const startedAt = new Date(Date.now() - 2500);
    const finishedAt = new Date();
    await forceRunStatus(flowRunId, RunStatusENUM.SUCCEEDED, {
      startedAt,
      finishedAt,
      result: { outputs: { v1: { value: 'done' } } },
    } as any);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.status).toBe(RunStatusENUM.SUCCEEDED);
    expect(res.body.result).toEqual({ outputs: { v1: { value: 'done' } } });
    expect(res.body.error).toBeNull();
    expect(typeof res.body.durationMs).toBe('number');
    expect(res.body.durationMs).toBeGreaterThan(0);
    expect(res.body.finishedAt).toBeTruthy();
    expect(res.body.startedAt).toBeTruthy();
  });

  it('FAILED run echoes error not result, and omits Retry-After', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);
    await forceRunStatus(flowRunId, RunStatusENUM.FAILED, {
      startedAt: new Date(Date.now() - 1000),
      finishedAt: new Date(),
      error: { code: 'COMPONENT_ERROR', message: 'Something went wrong' },
      result: null,
    } as any);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.status).toBe(RunStatusENUM.FAILED);
    expect(res.body.error).toEqual({ code: 'COMPONENT_ERROR', message: 'Something went wrong' });
    expect(res.body.result).toBeNull();
  });

  it('cross-trigger isolation: trigger A key cannot read trigger B run → 404', async () => {
    const triggerA = await createTrigger(org, userEdit);
    const triggerB = await createTrigger(org, userEdit);
    // Fire a run via trigger B.
    const flowRunIdB = await fireWebhook(org, { triggerId: triggerB.triggerId, signingSecret: triggerB.signingSecret });

    // Attempt to read trigger B's run using trigger A's key (supplying A's triggerId in URL).
    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${triggerA.triggerId}/runs/${flowRunIdB}`)
      .set('X-Api-Key', triggerA.signingSecret)
      .expect(404);

    expect(res.body.error).toBe('not_found');
  });

  it('cross-flow isolation: wrong flowId in URL → 404', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);

    // Use a random valid-looking UUID that is NOT the flow's flowId.
    const wrongFlowId = '00000000-0000-4000-8000-000000000001';
    const res = await request(app.getHttpServer())
      .get(`/webhooks/${wrongFlowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(404);

    // The guard looks up trigger by (triggerId, flowId). With wrong flowId the
    // trigger row is not found, so the guard returns 404 not_found before the
    // run lookup even happens.
    expect(res.body.error).toBe('not_found');
  });

  it('missing X-Api-Key header returns 401 with error: missing_api_key', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      // No X-Api-Key header
      .expect(401);

    expect(res.body.error).toBe('missing_api_key');
  });

  it('rate limit: pre-filling Redis counter to cap causes the next request to return 429', async () => {
    const trigger = await createTrigger(org, userEdit);
    const flowRunId = await fireWebhook(org, trigger);

    // Pre-set the Redis rate limit key to the cap so that the next INCR
    // pushes it over.
    const key = `kf:whpoll:${trigger.triggerId}:rl`;
    await redis.set(key, WEBHOOK_POLL_RATE_LIMIT_PER_MIN, 'EX', 60);

    const res = await request(app.getHttpServer())
      .get(`/webhooks/${org.flow.flowId}/${trigger.triggerId}/runs/${flowRunId}`)
      .set('X-Api-Key', trigger.signingSecret)
      .expect(429);

    expect(res.body.error).toBe('too_many_requests');

    // Clean up so other tests aren't affected.
    await redis.del(key);
  });
});
