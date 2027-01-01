import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { FlowRun, FlowVersion, PermissionENUM, RoleENUM, RunStatusENUM, RunTriggerENUM, SecretRef, SignatureStrategyENUM, Trigger, TriggerKindENUM, WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { signHmacSha256 } from '@kineticflux/shared-dto/crypto';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { mountRequestBodies } from '../../src/requestBodies/mountRequestBodies.js';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { addVertexToPublishedVersion, deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';
import { httpServer, jsonBody } from '../helpers/http.js';

/**
 * Phase-1 webhook triggers e2e. The signature path is fully exercised
 * (happy / bad-sig / replay / disabled / unknown / large / null / empty).
 * The downstream FlowRun is enqueued but NOT executed — we don't spawn a
 * worker here. The test asserts a QUEUED row exists, which is the contract
 * the spec calls "async-only — return 202 immediately after enqueue".
 */
describe('Webhook ingress (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let userEdit: BootstrappedUser;
  let secretByPath: Map<string, string>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        // Capture every write so the read can return what was written.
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
    // Bodies are read as in main.ts.
    app = module.createNestApplication({ bodyParser: false });
    mountRequestBodies(app);
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    org = await seedOrgAndFlow(ds);
    userEdit = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.SECRET_MANAGE]);

    // The seeded flow's vertex `v1` is what triggers will reference.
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
    await app.close();
  });

  async function createTrigger(overrides?: Partial<{ enabled: boolean; replayWindowSeconds: number; maxBodyBytes: number; timestampHeader: string | null }>): Promise<{ triggerId: string; vertexId: string; signingSecret: string }> {
    const vertexId = `v-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const res = await request(httpServer(app))
      .post(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers`)
      .set('Authorization', `Bearer ${userEdit.accessToken}`)
      .send({
        vertexId,
        kind: TriggerKindENUM.WEBHOOK,
        name: 'e2e-trigger',
        config: {
          signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
          signatureHeader: 'X-Kf-Signature',
          timestampHeader: overrides?.timestampHeader === undefined ? null : overrides.timestampHeader,
          replayWindowSeconds: overrides?.replayWindowSeconds ?? 300,
          maxBodyBytes: overrides?.maxBodyBytes ?? 1_048_576,
          vendor: 'generic',
        },
      })
      .expect(201);
    const body = jsonBody<{ triggerId: string; signingSecret: string }>(res);
    if (overrides?.enabled === false) {
      await ds.getRepository(Trigger).update({ triggerId: body.triggerId }, { enabled: false });
    }
    // Satisfy the bug-#19 publish-gate: the webhook ingress requires the
    // trigger's vertex to be present in the published FlowVersion's graph.
    // Tests short-circuit the real publish path by editing the existing
    // published version row in place.
    await addVertexToPublishedVersion(ds, org.flow.flowId, { id: vertexId });
    return {
      triggerId: body.triggerId,
      vertexId,
      signingSecret: body.signingSecret,
    };
  }

  it('takes as much of a body as the sender may send, and leaves the rest to the guards', async () => {
    const post = (path: string, bytes: number, headers: Record<string, string> = {}): request.Test =>
      request(httpServer(app))
        .post(path)
        .set({ 'Content-Type': 'application/json', ...headers })
        .send(JSON.stringify({ filler: 'x'.repeat(bytes) }));
    const flows = `/organizations/${org.org.organizationId}/flows`;
    const user = { Authorization: `Bearer ${userEdit.accessToken}` };

    const refused = await post('/auth/login', 20_000).expect(413);
    expect(jsonBody<{ statusCode: number; message: string }>(refused)).toMatchObject({ statusCode: 413, message: 'Request body is too large. The limit is 16 KB.' });
    await post(flows, 1_100_000, user).expect(413);
    // Read, and refused for what is in it.
    await post(flows, 900_000, user).expect(400);
    // Not read: the client is told that its token is no longer valid, and not that the flow is too large.
    await post(flows, 900_000, { Authorization: 'Bearer expired' }).expect(401);
    const internalToken = process.env.SVC_INTERNAL_TOKEN;
    process.env.SVC_INTERNAL_TOKEN = 'the-token-of-the-runner-in-this-test';
    try {
      await post(`/internal/runs/${org.flow.flowId}/terminal`, 900_000, { Authorization: 'Bearer another' }).expect(401);
    } finally {
      if (internalToken === undefined) delete process.env.SVC_INTERNAL_TOKEN;
      else process.env.SVC_INTERNAL_TOKEN = internalToken;
    }
    await post(`/webhooks/${org.flow.flowId}/${org.flow.flowId}`, 2_200_000).expect(413);
  });

  it('happy path: signed POST returns 202 with runId and writes ACCEPTED delivery + QUEUED run', async () => {
    const t = await createTrigger();
    const body = JSON.stringify({ hello: 'world' });
    const sig = signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body, 'utf8') });

    const res = await request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', sig).send(body).expect(202);

    const resBody = jsonBody<{ flowRunId: string; organizationId: string; flowId: string; triggerId: string }>(res);
    expect(resBody.flowRunId).toMatch(/^[0-9a-f-]{36}$/);
    expect(resBody.organizationId).toBe(org.org.organizationId);
    expect(resBody.flowId).toBe(org.flow.flowId);
    expect(resBody.triggerId).toBe(t.triggerId);

    const run = await ds.getRepository(FlowRun).findOneOrFail({ where: { flowRunId: resBody.flowRunId } });
    // A worker spawned by a parallel suite may transition the run before this
    // assertion runs. Accept any non-failed status.
    expect([RunStatusENUM.QUEUED, RunStatusENUM.RUNNING, RunStatusENUM.SUCCEEDED]).toContain(run.status);
    expect(run.triggeredBy).toBe(RunTriggerENUM.WEBHOOK);
    expect(run.inputs).toMatchObject({ [t.vertexId]: { body: { hello: 'world' } } });

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId } });
    const accepted = deliveries.find((d) => d.result === WebhookDeliveryResultENUM.ACCEPTED);
    expect(accepted).toBeDefined();
    expect(accepted!.flowRunId).toBe(resBody.flowRunId);
    expect(accepted!.status).toBe(202);
    expect(accepted!.bodyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an event of a type that is not selected starts no run, however often it is sent; once it is selected, it does (runner-130-02)', async () => {
    const t = await createTrigger();
    const publish = async (eventTypes: string[]): Promise<void> => {
      const versions = ds.getRepository(FlowVersion);
      const { data } = await versions.findOneByOrFail({ flowVersionId: org.flow.publishedVersionId! });
      data.nodes.find((n) => n.id === t.vertexId)!.data = { componentId: 'stripe.stripe_events_trigger', eventTypes };
      await versions.update({ flowVersionId: org.flow.publishedVersionId! }, { data: data as never });
    };
    const body = JSON.stringify({ type: 'charge.succeeded' });
    const send = (signature = signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body) })) =>
      request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', signature).send(body);
    const runs = () => ds.getRepository(FlowRun).countBy({ organizationId: org.org.organizationId, triggerId: t.triggerId });

    await publish(['invoice.paid']);
    for (let i = 0; i < 2; i++) expect((await send().expect(200)).body).toEqual({ status: 'ignored' });
    await send('sha256=deadbeef').expect(401);
    expect(await runs()).toBe(0);
    const logged = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId }, order: { receivedAt: 'ASC' } });
    expect(logged.map((d) => [d.result, d.status, d.flowRunId])).toEqual([
      ['EVENT_NOT_SELECTED', 200, null],
      ['EVENT_NOT_SELECTED', 200, null],
      ['SIGNATURE_INVALID', 401, null],
    ]);

    await publish(['invoice.paid', 'charge.succeeded']);
    const { flowRunId } = jsonBody<{ flowRunId: string }>(await send().expect(202));
    expect(jsonBody<{ flowRunId: string }>(await send().expect(202)).flowRunId).toBe(flowRunId);
    expect(await runs()).toBe(1);
  });

  it('the token of an unsigned Notion handshake is shown to an editor, and counts only once a person has supplied it (runner-101-02)', async () => {
    const vertexId = 'v-notion';
    const notion = { componentId: 'notion.notion_webhook_trigger', vendor: 'notion', signatureStrategy: SignatureStrategyENUM.HMAC_SHA256, signatureHeader: 'X-Notion-Signature', timestampHeader: null, secretProvenance: 'VENDOR_MINTED' };
    const orgId = org.org.organizationId;
    const { triggerId } = await ds.getRepository(Trigger).save({ organizationId: orgId, flowId: org.flow.flowId, vertexId, kind: TriggerKindENUM.WEBHOOK, enabled: true, config: notion });
    await addVertexToPublishedVersion(ds, org.flow.flowId, { id: vertexId, componentId: notion.componentId });
    const send = (body: object, signedWith?: string) => {
      const text = JSON.stringify(body);
      const req = request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${triggerId}`).set('Content-Type', 'application/json');
      if (signedWith) void req.set('X-Notion-Signature', signHmacSha256({ secret: signedWith, body: Buffer.from(text) }));
      return req.send(text);
    };
    const base = `/organizations/${orgId}/flows/${org.flow.flowId}/triggers/${triggerId}`;
    const shown = (token = userEdit.accessToken) => request(httpServer(app)).get(`${base}/handshakes`).set('Authorization', `Bearer ${token}`);
    const [foreign, real] = ['secret_of_a_stranger_who_knows_the_address', 'secret_' + 'tMrlL1qK5vuQAh1b6cZGhFChZTSYJlce98V0pYn7yBl'];

    expect((await shown().expect(200)).body).toEqual({ awaitsSecret: true, takesTokens: true, handshakes: [] });
    for (const token of [foreign, real, real]) await send({ verification_token: token }).expect(200);

    const list = await shown().expect(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(jsonBody<{ handshakes: Array<{ token: string }> }>(list).handshakes.map((h) => h.token)).toEqual([real, foreign]);
    const redis = app.get<Redis>(IB_REDIS_CLIENT, { strict: false });
    const stored = await redis.lrange(`kf:webhook:handshake:${triggerId}`, 0, -1);
    expect(stored).toHaveLength(2);
    expect(stored.join()).not.toContain('secret_');
    expect(await redis.pttl(`kf:webhook:handshake:${triggerId}`)).toBeGreaterThan(3_500_000);

    const reader = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
    await shown(reader.accessToken).expect(403);
    await deleteBootstrappedUser(ds, reader);
    await request(httpServer(app)).get(`/organizations/${orgId}/flows/${orgId}/triggers/${triggerId}/handshakes`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(404);

    // None of them verifies anything yet.
    const event = { type: 'page.created', id: 'e1' };
    for (const token of [foreign, real]) await send(event, token).expect(401);

    const supply = (signingSecret: string) => request(httpServer(app)).put(`${base}/signing-secret`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ signingSecret }).expect(204);
    // A wrong one verifies nothing, so Notion can be asked to send its own again (svc-1006-04).
    await supply(foreign);
    expect((await shown().expect(200)).body).toEqual({ awaitsSecret: false, takesTokens: true, handshakes: [] });
    await send(event, real).expect(401);
    await send({ verification_token: real }).expect(200);
    expect(jsonBody<{ handshakes: Array<{ token: string }> }>(await shown().expect(200)).handshakes.map((h) => h.token)).toEqual([real]);

    await supply(real);
    await send({ verification_token: foreign }).expect(200);
    await send(event, real).expect(202);
    // It has verified a request: nothing takes its place, and nothing is shown.
    expect((await shown().expect(200)).body).toEqual({ awaitsSecret: false, takesTokens: false, handshakes: [] });
    expect(await redis.exists(`kf:webhook:handshake:${triggerId}`)).toBe(0);
    await send(event, foreign).expect(401);
    await send({ verification_token: foreign }).expect(401);
    expect(await redis.exists(`kf:webhook:handshake:${triggerId}`)).toBe(0);
    await send({ ...event, id: 'e2' }, real).expect(202);
  });

  it('empty {} body is valid and produces 202', async () => {
    const t = await createTrigger();
    const body = '{}';
    const sig = signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body, 'utf8') });
    const res = await request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', sig).send(body).expect(202);
    expect(jsonBody<{ flowRunId: string }>(res).flowRunId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('bad signature returns 401 with generic body and writes SIGNATURE_INVALID delivery', async () => {
    const t = await createTrigger();
    const body = JSON.stringify({ x: 1 });
    const res = await request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', 'sha256=deadbeef').send(body).expect(401);
    const resBody = jsonBody<{ error: string }>(res);
    expect(resBody.error).toBe('unauthorized');
    // Generic 401 — must not leak the specific reason.
    expect(JSON.stringify(resBody).toLowerCase()).not.toContain('signature_invalid');

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId } });
    expect(deliveries.some((d) => d.result === WebhookDeliveryResultENUM.SIGNATURE_INVALID)).toBe(true);
  });

  it('missing signature header returns 401', async () => {
    const t = await createTrigger();
    const res = await request(httpServer(app))
      .post(`/webhooks/${org.flow.flowId}/${t.triggerId}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ x: 1 }))
      .expect(401);
    expect(jsonBody<{ error: string }>(res).error).toBe('unauthorized');
  });

  it('unknown trigger UUID returns 401 + NOT_FOUND delivery', async () => {
    // SECURITY (audit I4, commit b21786c): the HTTP response is 401 (not 404)
    // so callers cannot enumerate valid (flowId, triggerId) pairs. The delivery
    // log still records NOT_FOUND so operators can debug missing triggers.
    const fakeTriggerId = '00000000-0000-4000-8000-000000000999';
    const res = await request(httpServer(app))
      .post(`/webhooks/${org.flow.flowId}/${fakeTriggerId}`)
      .set('Content-Type', 'application/json')
      .set('X-Kf-Signature', 'sha256=anything')
      .send(JSON.stringify({ x: 1 }))
      .expect(401);
    expect(jsonBody<{ error: string }>(res).error).toBe('unauthorized');

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { result: WebhookDeliveryResultENUM.NOT_FOUND } });
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
  });

  it('disabled trigger returns 401 + TRIGGER_DISABLED delivery', async () => {
    const t = await createTrigger({ enabled: false });
    const body = JSON.stringify({ hello: 'world' });
    const sig = signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body, 'utf8') });
    // SECURITY (audit W10): uniform 401 so callers cannot distinguish a disabled
    // trigger from a non-existent one — delivery log still records TRIGGER_DISABLED
    // for operator visibility.
    const res = await request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', sig).send(body).expect(401);
    expect(jsonBody<{ error: string }>(res).error).toBe('unauthorized');

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId, result: WebhookDeliveryResultENUM.TRIGGER_DISABLED } });
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
  });

  it('a body over maxBodyBytes gets a 413 only from a sender with the secret, and the uniform 401 from anybody else (svc-1025-01)', async () => {
    const t = await createTrigger({ maxBodyBytes: 100 });
    const body = JSON.stringify({ huge: 'x'.repeat(500) });
    const send = (secret: string) =>
      request(httpServer(app))
        .post(`/webhooks/${org.flow.flowId}/${t.triggerId}`)
        .set('Content-Type', 'application/json')
        .set('X-Kf-Signature', signHmacSha256({ secret, body: Buffer.from(body, 'utf8') }))
        .send(body);

    const other = await send('not the secret').expect(401);
    expect(jsonBody<{ error: string }>(other).error).toBe('unauthorized');
    // Must not leak the oversize reason in the caller-visible body.
    expect(JSON.stringify(jsonBody<Record<string, unknown>>(other)).toLowerCase()).not.toContain('payload');
    expect(jsonBody<{ error: string }>(await send(t.signingSecret).expect(413)).error).toBe('payload_too_large');

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId, result: WebhookDeliveryResultENUM.PAYLOAD_TOO_LARGE } });
    expect(deliveries.map(({ status }) => status)).toEqual([413, 413]);
  });

  it('replay window expired returns 401 + REPLAY_WINDOW_EXPIRED', async () => {
    const t = await createTrigger({ timestampHeader: 'X-Kf-Timestamp', replayWindowSeconds: 60 });
    // Generate a signed-payload with an expired timestamp.
    const body = JSON.stringify({ x: 1 });
    const ts = new Date(Date.now() - 600_000).toISOString();
    const signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), Buffer.from(body, 'utf8')]);
    const sig = signHmacSha256({ secret: t.signingSecret, body: signed });
    const res = await request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', sig).set('X-Kf-Timestamp', ts).send(body).expect(401);
    expect(jsonBody<{ error: string }>(res).error).toBe('unauthorized');

    const deliveries = await ds.getRepository(WebhookDelivery).find({ where: { triggerId: t.triggerId, result: WebhookDeliveryResultENUM.REPLAY_WINDOW_EXPIRED } });
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
  });

  describe('the deliveries that the author of the flow sees (svc-999-01)', () => {
    interface List {
      deliveries: Array<{ webhookDeliveryId: string; receivedAt: string; result: string; eventType: string | null; flowRunId: string | null }>;
      nextBefore: string | null;
      unverified: Array<{ result: string; count: number; lastReceivedAt: string }>;
    }
    const list = (triggerId: string, query = '', orgId = org.org.organizationId) =>
      request(httpServer(app)).get(`/organizations/${orgId}/flows/${org.flow.flowId}/triggers/${triggerId}/deliveries${query}`).set('Authorization', `Bearer ${userEdit.accessToken}`);

    const shopify = async (eventTypes: string[]) => {
      const t = await createTrigger();
      const versions = ds.getRepository(FlowVersion);
      const { data } = await versions.findOneByOrFail({ flowVersionId: org.flow.publishedVersionId! });
      data.nodes.find((n) => n.id === t.vertexId)!.data = { componentId: 'shopify.shopify_events_trigger', eventTypes };
      await versions.update({ flowVersionId: org.flow.publishedVersionId! }, { data: data as never });
      const send = (id: number, topic: string, signed = true) => {
        const body = JSON.stringify({ id });
        const signature = signed ? signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body) }) : 'sha256=deadbeef';
        return request(httpServer(app)).post(`/webhooks/${org.flow.flowId}/${t.triggerId}`).set('Content-Type', 'application/json').set('X-Kf-Signature', signature).set('X-Shopify-Topic', topic).send(body);
      };
      return { ...t, send };
    };

    it('lists what the vendor sent, newest first, and only counts what a stranger sent', async () => {
      const t = await shopify(['orders/create']);
      const { flowRunId } = jsonBody<{ flowRunId: string }>(await t.send(1, 'orders/create').expect(202));
      await t.send(2, 'orders/paid').expect(200);
      for (const id of [3, 4]) await t.send(id, 'a stranger wrote this', false).expect(401);

      const res = await list(t.triggerId).expect(200);
      const { deliveries, nextBefore, unverified } = jsonBody<List>(res);
      expect(deliveries.map(({ result, eventType, flowRunId: run }) => [result, eventType, run])).toEqual([
        ['EVENT_NOT_SELECTED', 'orders/paid', null],
        ['ACCEPTED', 'orders/create', flowRunId],
      ]);
      expect(Object.keys(deliveries[0]).sort()).toEqual(['eventType', 'flowRunId', 'receivedAt', 'result', 'webhookDeliveryId']);
      expect(nextBefore).toBeNull();
      expect(unverified).toEqual([{ result: 'SIGNATURE_INVALID', count: 2, lastReceivedAt: expect.stringMatching(/^\d{4}-.*Z$/) as string }]);
      expect(res.text).not.toContain('stranger');
    });

    it('gives every row once over the pages, also those of the same moment', async () => {
      const t = await shopify([]);
      const receivedAt = new Date();
      const rows = Array.from({ length: 5 }, () => ({ organizationId: org.org.organizationId, triggerId: t.triggerId, flowId: org.flow.flowId, result: WebhookDeliveryResultENUM.BAD_REQUEST, status: 400, verified: true, receivedAt }));
      await ds.getRepository(WebhookDelivery).save(rows);
      const seen: string[] = [];
      let before: string | null = null;
      let pages = 0;
      do {
        const page: List = jsonBody<List>(await list(t.triggerId, `?limit=2${before ? `&before=${before}` : ''}`).expect(200));
        seen.push(...page.deliveries.map((d) => d.webhookDeliveryId));
        before = page.nextBefore;
        pages += 1;
      } while (before);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(5);
      expect(seen).toEqual([...seen].sort().reverse());
    });

    it('shows no row twice when the last one of a page is accepted again meanwhile (svc-1006-02)', async () => {
      const t = await shopify([]);
      const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
      const base = { organizationId: org.org.organizationId, triggerId: t.triggerId, flowId: org.flow.flowId, result: WebhookDeliveryResultENUM.BAD_REQUEST, status: 400, verified: true };
      const [, second, third] = await ds.getRepository(WebhookDelivery).save([1, 2, 3].map((minutes) => ({ ...base, receivedAt: at(minutes) })));
      const first = jsonBody<List>(await list(t.triggerId, '?limit=2').expect(200));
      expect(first.deliveries[1].webhookDeliveryId).toBe(second.webhookDeliveryId);
      await ds.getRepository(WebhookDelivery).update({ webhookDeliveryId: second.webhookDeliveryId }, { receivedAt: new Date() });
      const next = jsonBody<List>(await list(t.triggerId, `?limit=2&before=${first.nextBefore}`).expect(200));
      expect(next.deliveries.map((d) => d.webhookDeliveryId)).toEqual([third.webhookDeliveryId]);
    });

    it('names the event that came last when an accepted row is used again (svc-1006-05)', async () => {
      const t = await shopify([]);
      // Two names that svc does not know count as one event, if the body is the same.
      await t.send(1, 'made/up').expect(202);
      await ds.getRepository(WebhookDelivery).update({ triggerId: t.triggerId }, { receivedAt: new Date(Date.now() - 3_600_000) });
      const redis = app.get<Redis>(IB_REDIS_CLIENT, { strict: false });
      const keys = await redis.keys(`*${t.triggerId}*`);
      if (keys.length) await redis.del(keys); // the guard against repeats remembers longer than the row
      await t.send(1, 'made/up2').expect(202);
      const { deliveries } = jsonBody<List>(await list(t.triggerId).expect(200));
      expect(deliveries.map((d) => [d.result, d.eventType])).toEqual([['ACCEPTED', 'made/up2']]);
    });

    it('two events of Shopify with the same body are two runs, and one that is sent again is none (svc-119-02)', async () => {
      const t = await shopify([]);
      const runs: unknown[] = [];
      for (const topic of ['orders/create', 'orders/paid', 'orders/paid']) runs.push(jsonBody<{ flowRunId: string }>(await t.send(1, topic).expect(202)).flowRunId);
      expect(new Set(runs).size).toBe(2);
      expect(runs[2]).toBe(runs[1]);
      const { deliveries } = jsonBody<List>(await list(t.triggerId).expect(200));
      expect(deliveries.map((d) => [d.result, d.eventType])).toEqual([
        ['ACCEPTED', 'orders/paid'],
        ['ACCEPTED', 'orders/create'],
      ]);
    });

    it('keeps one line of at most 100 characters of the name', async () => {
      const t = await shopify(['orders/create']);
      // A header cannot hold a line break; the others name the event in the body.
      const versions = ds.getRepository(FlowVersion);
      const { data } = await versions.findOneByOrFail({ flowVersionId: org.flow.publishedVersionId! });
      data.nodes.find((n) => n.id === t.vertexId)!.data = { componentId: 'stripe.stripe_events_trigger', eventTypes: ['x'] };
      await versions.update({ flowVersionId: org.flow.publishedVersionId! }, { data: data as never });
      const body = JSON.stringify({ type: `a\n\u202Eb\u0000 ${'c '.repeat(200)}` });
      await request(httpServer(app))
        .post(`/webhooks/${org.flow.flowId}/${t.triggerId}`)
        .set('Content-Type', 'application/json')
        .set('X-Kf-Signature', signHmacSha256({ secret: t.signingSecret, body: Buffer.from(body) }))
        .send(body)
        .expect(200);
      const [{ eventType }] = jsonBody<List>(await list(t.triggerId).expect(200)).deliveries;
      expect(eventType).toMatch(/^a b (c )+c?$/);
      expect(eventType!.length).toBeLessThanOrEqual(100);
    });

    it('needs the right to read flows, and a trigger of this organization', async () => {
      const t = await shopify([]);
      await list(t.triggerId, '?limit=0').expect(400);
      await list(t.triggerId, '?before=x').expect(400);
      await list('7e2c4a30-7b9c-7f8a-8c1e-1234567890ab').expect(404);
      const other = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.SECRET_MANAGE]);
      try {
        await list(t.triggerId).set('Authorization', `Bearer ${other.accessToken}`).expect(403);
      } finally {
        await deleteBootstrappedUser(ds, other);
      }
    });
  });
});
