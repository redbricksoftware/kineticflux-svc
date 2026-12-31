import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Flow, FlowRun, FlowVersion, PermissionENUM, SecretRef, SignatureStrategyENUM, Trigger, TriggerWithSecretDTO, WebhookDelivery, type FlowGraph } from '@kineticflux/shared-dto';
import { signHmacSha256 } from '@kineticflux/shared-dto/crypto';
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
  let publisher: BootstrappedUser;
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
    if (publisher) await deleteBootstrappedUser(ds, publisher);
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

  // ---------------------------------------------------------------------------
  // Slack CHAT trigger provisioning — 2026-08-12-slackchatprov-1-1
  // ---------------------------------------------------------------------------
  //
  // Three gaps made this component unreachable end-to-end and each is only
  // observable through the real stack: the runner manifest carried no
  // `webhookSignature`, so no Trigger row and no signing secret were ever
  // provisioned; `buildConnectorWebhookExtraConfig` never copied
  // `sessionKeyStrategy`; and the key was absent from `WebhookTriggerConfigDTO`,
  // so the ValidationPipe this suite installs (whitelist + forbidNonWhitelisted,
  // production parity) 400'd any client that sent it. These run against real
  // Postgres + the real pipe for exactly that reason.

  describe('Slack chat trigger provisioning', () => {
    function makeChatGraph(vertexId: string, data: Record<string, unknown> = {}): FlowGraph {
      return {
        nodes: [
          {
            id: vertexId,
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: 'slack.slack_chat_trigger', ...data },
          },
        ] as FlowGraph['nodes'],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
    }

    async function saveGraph(graph: FlowGraph): Promise<FlowWithTriggerSecretsDTO> {
      const res = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ data: graph }).expect(200);
      return jsonBody<FlowWithTriggerSecretsDTO>(res);
    }

    async function readTrigger(vertexId: string): Promise<Trigger> {
      return ds.getRepository(Trigger).findOneOrFail({ where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, vertexId } });
    }

    it('provisions a Trigger row from a chat vertex, fail-closed awaiting Slack’s own secret', async () => {
      const vertexId = `chat-${Date.now()}-1`;

      const saved = await saveGraph(makeChatGraph(vertexId));

      // Gap 1: without the manifest's webhookSignature flag the vertex was not
      // in CONNECTOR_WEBHOOK_TRIGGER_INDEX, so no Trigger row existed at all.
      const row = await readTrigger(vertexId);
      const config = row.config;
      expect(row.enabled).toBe(true);
      expect(config['componentId']).toBe('slack.slack_chat_trigger');
      expect(config['vendor']).toBe('slack');
      expect(config['signatureStrategy']).toBe('HMAC_SHA256');

      // VENDOR_MINTED: Slack generates the Signing Secret and accepts none, so
      // svc mints NOTHING (a random hex could never match, and every delivery
      // would 401 behind an indistinguishable SIGNATURE_INVALID). The row is
      // provisioned in the explicit "awaiting vendor secret" state instead.
      expect(config['secretProvenance']).toBe('VENDOR_MINTED');
      expect(row.signingSecretRefId).toBeNull();
      expect(saved.triggerSecrets?.[vertexId]?.signingSecret).toBeUndefined();
      // The platform-owned polling credential is unaffected — it is never sent
      // to the vendor — so the reveal envelope still carries it.
      expect(saved.triggerSecrets?.[vertexId]?.pollingSecret).toMatch(/^[0-9a-f]{64}$/);

      // Absent, not defaulted: the author chose nothing, and both the runner
      // schema and the ingress read absent as THREAD.
      expect(config).not.toHaveProperty('sessionKeyStrategy');
    });

    /** Slack's own scheme: `v0=` + hex HMAC-SHA256 over `v0:{ts}:{rawBody}`. */
    function slackSignature(secret: string, tsEpochSec: string, body: string): string {
      return `v0=${createHmac('sha256', secret).update(`v0:${tsEpochSec}:${body}`, 'utf8').digest('hex')}`;
    }

    /**
     * `url_verification` is the ideal probe for "does this trigger verify with
     * the secret we supplied": the controller answers it 200 + `{ challenge }`
     * AFTER the signature check and BEFORE any run machinery, so the assertion
     * turns on the signature alone and not on publish state or enqueue.
     */
    function deliverHandshake(triggerId: string, secret: string, challenge: string): request.Test {
      const body = JSON.stringify({ type: 'url_verification', challenge });
      const ts = String(Math.floor(Date.now() / 1000));
      return request(httpServer(app))
        .post(`/triggers/slack/events/${triggerId}`)
        .set('Content-Type', 'application/json')
        .set('X-Slack-Request-Timestamp', ts)
        .set('X-Slack-Signature', slackSignature(secret, ts, body))
        .send(body);
    }

    it('accepts Slack’s own Signing Secret through the vendor intake path, and then verifies with it', async () => {
      const vertexId = `chat-${Date.now()}-6`;
      await saveGraph(makeChatGraph(vertexId));
      const { triggerId } = await readTrigger(vertexId);
      // A real Slack Signing Secret's shape: 32 lowercase hex chars.
      const slackSecret = '0123456789abcdef0123456789abcdef';

      // Fail-closed BEFORE intake: no secret is stored, so a correctly-formed
      // delivery is rejected rather than accepted on a secret we invented.
      await deliverHandshake(triggerId, slackSecret, 'before-intake').expect(401);

      // NOTE on the 201 below: this route is a plain @Post with no @HttpCode, so
      // NestJS answers 201, not the 200 its class doc claims. Harmless — Slack
      // treats any 2xx as delivered — but the docstring is wrong, reported.

      // The other half of "provisionable end-to-end": under the platform-minted
      // default this PUT was refused with `trigger_secret_is_platform_minted`,
      // leaving no way to install the only secret Slack actually signs with.
      await request(httpServer(app)).put(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/${triggerId}/signing-secret`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ signingSecret: slackSecret }).expect(204);

      const row = await readTrigger(vertexId);
      expect(row.signingSecretRefId).toEqual(expect.any(String));
      expect(row.config).toMatchObject({ signingSecretSupplied: true });

      // The point of the whole change: a delivery signed with the OPERATOR'S
      // secret now verifies.
      const ok = await deliverHandshake(triggerId, slackSecret, 'after-intake').expect(201);
      expect(jsonBody<{ challenge: string }>(ok).challenge).toBe('after-intake');

      // Negative control — without it the 200 above would also pass if the
      // controller had stopped checking signatures at all.
      await deliverHandshake(triggerId, 'ffffffffffffffffffffffffffffffff', 'wrong-key').expect(401);
    });

    it('refuses to rotate a vendor-minted Slack trigger — re-minting would break it', async () => {
      const vertexId = `chat-${Date.now()}-7`;
      await saveGraph(makeChatGraph(vertexId));
      const { triggerId } = await readTrigger(vertexId);

      // Rotation mints 32 random bytes Slack has never seen. For a platform-
      // minted trigger that is the supported way to get a fresh secret; here it
      // would replace the operator's working secret with a useless one, so both
      // rotate entry points must refuse. The operator's path is: rotate on
      // Slack's side, then re-supply via the intake route above.
      // Both entry points funnel through TriggerCrudService.update, but assert
      // each so a future direct-rotate path cannot skip the guard silently.
      const byId = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/${triggerId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ rotateSecret: true }).expect(400);
      expect(JSON.stringify(byId.body)).toContain('cannot_rotate_vendor_minted_secret');

      const byVertex = await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/by-vertex/${vertexId}/rotate`).set('Authorization', `Bearer ${userEdit.accessToken}`).expect(400);
      expect(JSON.stringify(byVertex.body)).toContain('cannot_rotate_vendor_minted_secret');

      // Still no minted secret on the row.
      expect((await readTrigger(vertexId)).signingSecretRefId).toBeNull();
    });

    // LIMITATION, pinned deliberately rather than left as a surprise.
    //
    // `flowGraph.validator.validateInputKeys` rejects any `node.data` key that is
    // not a declared manifest input, so a graph cannot carry trigger config for a
    // component that declares none. NEITHER Slack trigger declares one: both list
    // only `data`. (GitHub's does declare `Input.multiselect({name:'eventTypes'})`,
    // which is exactly why ITS canvas filter reaches the save path.) So for Slack,
    // trigger config is configured through the trigger CRUD API, never the graph —
    // which is the path the tests below exercise.
    //
    // `buildConnectorWebhookExtraConfig` already copies `sessionKeyStrategy` by key
    // and is unit-tested; it starts firing for this trigger the moment the runner
    // declares the input. That is the recommended follow-up (runner v3, mirroring
    // github_webhook_trigger's own v1 -> v2), and this test is what will go red and
    // tell the next person to delete it.
    it('cannot carry trigger config on the graph — this trigger declares no such canvas input', async () => {
      const vertexId = `chat-${Date.now()}-2`;

      const res = await request(httpServer(app))
        .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
        .set('Authorization', `Bearer ${userEdit.accessToken}`)
        .send({ data: makeChatGraph(vertexId, { sessionKeyStrategy: 'CHANNEL' }) });

      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('UNKNOWN_INPUT');
    });

    it('accepts a client PATCH carrying sessionKeyStrategy and round-trips it into config', async () => {
      const vertexId = `chat-${Date.now()}-4`;
      await saveGraph(makeChatGraph(vertexId));
      const { triggerId } = await readTrigger(vertexId);

      // Gap 3: before the DTO field existed this was a 400 from the pipe, so no
      // client could configure session scoping at all.
      const res = await request(httpServer(app))
        .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/${triggerId}`)
        .set('Authorization', `Bearer ${userEdit.accessToken}`)
        .send({ config: { sessionKeyStrategy: 'USER' } })
        .expect(200);

      expect(jsonBody<TriggerWithSecretDTO>(res).config['sessionKeyStrategy']).toBe('USER');
      const stored = (await readTrigger(vertexId)).config;
      expect(stored['sessionKeyStrategy']).toBe('USER');
      // `componentId` is not a DTO field, so the ValidationPipe never lets a
      // client near it and the ingress keeps routing on it.
      expect(stored['componentId']).toBe('slack.slack_chat_trigger');

      // The rest of the stored config SURVIVES a single-field PATCH. This
      // assertion was deliberately omitted when this test was written, because
      // it was then FALSE: `plainToInstance(WebhookTriggerConfigDTO, {...})`
      // materialises every declared property as an own key valued `undefined`
      // under `useDefineForClassFields`, and `update()` spread those undefineds
      // straight over the stored blob, wiping every field the client did not
      // send. Fixed by stripping the unsupplied keys at the merge (see
      // `omitUndefined`), and this is the end-to-end proof through the REAL
      // ValidationPipe rather than a hand-built DTO.
      expect(stored['signatureStrategy']).toBe(SignatureStrategyENUM.HMAC_SHA256);
      expect(stored['vendor']).toBe('slack');
      expect(stored['secretProvenance']).toBe('VENDOR_MINTED');
      expect(stored['replayWindowSeconds']).toBe(300);
    });

    it('400s a PATCH naming a strategy the ingress cannot evaluate', async () => {
      const vertexId = `chat-${Date.now()}-5`;
      await saveGraph(makeChatGraph(vertexId));
      const { triggerId } = await readTrigger(vertexId);

      // Unlike the flow-save path, a client naming a specific value is told it
      // is not one — @IsEnum on the DTO. Both the removed member and a typo.
      for (const sessionKeyStrategy of ['CUSTOM', 'thread', 'PER_MOON_PHASE']) {
        await request(httpServer(app)).patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/triggers/${triggerId}`).set('Authorization', `Bearer ${userEdit.accessToken}`).send({ config: { sessionKeyStrategy } }).expect(400);
      }

      expect((await readTrigger(vertexId)).config).not.toHaveProperty('sessionKeyStrategy');
    });
  });

  describe('connector triggers whose vendor owns the secret, or sends a verification token', () => {
    beforeAll(async () => {
      publisher = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH, PermissionENUM.SECRET_MANAGE]);
    });

    const flowUrl = () => `/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`;

    async function save(vertexId: string, data: Record<string, unknown>): Promise<string> {
      const graph = { nodes: [{ id: vertexId, type: 'component', position: { x: 0, y: 0 }, data }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
      await request(httpServer(app)).patch(flowUrl()).set('Authorization', `Bearer ${publisher.accessToken}`).send({ data: graph }).expect(200);
      const row = await ds.getRepository(Trigger).findOneOrFail({ where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, vertexId } });
      return row.triggerId;
    }

    async function publish(): Promise<void> {
      const res = await request(httpServer(app)).post(`${flowUrl()}/publish`).set('Authorization', `Bearer ${publisher.accessToken}`);
      expect({ ok: res.status < 300, body: res.status < 300 ? null : (res.body as unknown) }).toEqual({ ok: true, body: null });
    }

    /** What the runner's own trigger makes of the inputs svc stored for the run (executed in the runner container image). */
    async function triggerOutput(componentId: string, triggerId: string, vertexId: string, eventTypes: string[]): Promise<unknown> {
      const run = await ds.getRepository(FlowRun).findOneOrFail({ where: { organizationId: org.org.organizationId, triggerId } });
      const seed = (run.inputs as Record<string, { data: string }>)[vertexId];
      const runnerImage = process.env.RUNNER_IMAGE ?? 'kineticflux-runner:local';
      const script = [
        "import { readFileSync } from 'node:fs';",
        "import { ComponentRegistry, registerAllComponents } from '/app/dist/index.js';",
        "const { componentId, seed, eventTypes } = JSON.parse(readFileSync(0, 'utf8'));",
        'const registry = new ComponentRegistry();',
        'registerAllComponents(registry);',
        'const TriggerClass = registry.get(componentId);',
        'const out = await new TriggerClass().build({ inputs: { ...seed, eventTypes } });',
        'process.stdout.write(JSON.stringify(out));',
      ].join('\n');
      const stdout = execFileSync('docker', ['run', '--rm', '-i', '--entrypoint', 'node', runnerImage, '--input-type=module', '-e', script], {
        input: JSON.stringify({ componentId, seed, eventTypes }),
        encoding: 'utf8',
      });
      return JSON.parse(stdout) as unknown;
    }

    // svc-114-02. Also D9: what the author does in the draft is not live.
    it('answers Meta with the token of the published version, however late it was entered', async () => {
      const vertexId = `wa-${Date.now()}`;
      const data = { componentId: 'whatsapp.whatsapp_messages_trigger' };
      const handshake = async (triggerId: string, token: string): Promise<number> =>
        (await request(httpServer(app)).get(`/webhooks/${org.flow.flowId}/${triggerId}`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '1158201444' })).status;

      // Saved first without a token, because the save is what creates the URL.
      const triggerId = await save(vertexId, data);
      await save(vertexId, { ...data, verifyToken: 'kf-verify-first' });
      expect(await handshake(triggerId, 'kf-verify-first')).toBe(401);
      await publish();
      expect(await handshake(triggerId, 'kf-verify-first')).toBe(200);

      await save(vertexId, { ...data, verifyToken: 'kf-verify-second' });
      expect(await handshake(triggerId, 'kf-verify-first')).toBe(200);
      await publish();
      expect(await handshake(triggerId, 'kf-verify-first')).toBe(401);
      expect(await handshake(triggerId, 'kf-verify-second')).toBe(200);
    });

    // svc-043-01, svc-114-03
    it('verifies Zendesk deliveries with the secret Zendesk generated', async () => {
      const vertexId = `zd-${Date.now()}`;
      const zendeskSecret = 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==';
      const triggerId = await save(vertexId, { componentId: 'zendesk.zendesk_events_trigger' });
      const body = JSON.stringify({ type: 'zen:event-type:ticket.created', id: 'cbe4028c-7239-495d-b020-f22348516046', detail: { id: '5158' }, subject: 'zen:ticket:5158', time: new Date().toISOString() });
      const deliver = async (): Promise<number> => {
        const timestamp = new Date().toISOString();
        const signature = createHmac('sha256', zendeskSecret).update(`${timestamp}${body}`).digest('base64');
        const res = await request(httpServer(app)).post(`/triggers/zendesk/events/${triggerId}`).set('Content-Type', 'application/json').set('X-Zendesk-Webhook-Signature', signature).set('X-Zendesk-Webhook-Signature-Timestamp', timestamp).send(body);
        return res.status;
      };
      await publish();
      expect(await deliver()).toBe(401);

      await request(httpServer(app)).put(`${flowUrl()}/triggers/${triggerId}/signing-secret`).set('Authorization', `Bearer ${publisher.accessToken}`).send({ signingSecret: zendeskSecret }).expect(204);

      expect(await deliver()).toBe(204);
      // ticketId, eventId and subject stay empty until the runner reads the documented fields (svc-043-02).
      expect(await triggerOutput('zendesk.zendesk_events_trigger', triggerId, vertexId, ['ticket.created'])).toMatchObject({ eventType: 'ticket.created', raw: JSON.parse(body) as object });
    });

    // svc-027-01
    it('gives the GitHub trigger the payload it can read', async () => {
      const vertexId = `gh-${Date.now()}`;
      const triggerId = await save(vertexId, { componentId: 'github.github_webhook_trigger' });
      await publish();
      const row = await ds.getRepository(Trigger).findOneOrFail({ where: { triggerId, organizationId: org.org.organizationId } });
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: row.signingSecretRefId!, organizationId: org.org.organizationId } });
      const secret = secretByPath.get(ref.vaultPath)!;
      const payload = { action: 'opened', issue: { number: 7, title: 'Broken' }, repository: { full_name: 'acme/my-repo' }, sender: { login: 'octocat' } };
      const body = JSON.stringify(payload);
      const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

      await request(httpServer(app)).post(`/triggers/github/events/${triggerId}`).set('Content-Type', 'application/json').set('X-GitHub-Event', 'issues').set('X-GitHub-Delivery', vertexId).set('X-Hub-Signature-256', signature).send(body).expect(204);

      expect(await triggerOutput('github.github_webhook_trigger', triggerId, vertexId, ['issues.opened'])).toMatchObject({ eventType: 'issues.opened', action: 'opened', repository: 'acme/my-repo', sender: 'octocat', raw: payload });
    });

    describe('which events start a run is what the author published, and what became of each is kept (svc-1001-03)', () => {
      const SECRET = '0123456789abcdef0123456789abcdef';
      const supplySecret = (triggerId: string) => request(httpServer(app)).put(`${flowUrl()}/triggers/${triggerId}/signing-secret`).set('Authorization', `Bearer ${publisher.accessToken}`).send({ signingSecret: SECRET }).expect(204);
      const mac = (text: string) => createHmac('sha256', SECRET).update(text);
      const post = (vendor: string, triggerId: string, headers: Record<string, string>, body: string) => request(httpServer(app)).post(`/triggers/${vendor}/events/${triggerId}`).set('Content-Type', 'application/json').set(headers).send(body);

      const zendesk = (triggerId: string, eventId: string): request.Test => {
        const body = JSON.stringify({ type: 'zen:event-type:ticket.created', id: eventId, zendesk_event_version: '2022-11-06', detail: { id: '1' } });
        const timestamp = new Date().toISOString();
        return post('zendesk', triggerId, { 'X-Zendesk-Webhook-Signature': mac(`${timestamp}${body}`).digest('base64'), 'X-Zendesk-Webhook-Signature-Timestamp': timestamp }, body);
      };
      const slack = (triggerId: string, eventId: string): request.Test => {
        const body = JSON.stringify({ type: 'event_callback', event_id: eventId, event: { type: 'message', text: 'hi', user: 'U1', channel: 'C1', ts: '1.2' } });
        const timestamp = String(Math.floor(Date.now() / 1000));
        return post('slack', triggerId, { 'X-Slack-Signature': `v0=${mac(`v0:${timestamp}:${body}`).digest('hex')}`, 'X-Slack-Request-Timestamp': timestamp }, body);
      };
      let githubSecret = '';
      const github = (triggerId: string, eventId: string): request.Test => {
        const body = JSON.stringify({ action: 'opened', issue: { number: 7 }, repository: { full_name: 'acme/r' } });
        return post('github', triggerId, { 'X-GitHub-Event': 'issues', 'X-GitHub-Delivery': eventId, 'X-Hub-Signature-256': `sha256=${createHmac('sha256', githubSecret).update(body).digest('hex')}` }, body);
      };
      const secretOfGithub = async (triggerId: string): Promise<void> => {
        const { signingSecretRefId } = await ds.getRepository(Trigger).findOneByOrFail({ triggerId });
        const { vaultPath } = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: signingSecretRefId! });
        githubSecret = secretByPath.get(vaultPath)!;
      };

      it.each([
        { vendor: 'zendesk', componentId: 'zendesk.zendesk_events_trigger', send: zendesk, before: supplySecret, sent: 'ticket.created', other: 'ticket.merged' },
        { vendor: 'slack', componentId: 'slack.slack_events_trigger', send: slack, before: supplySecret, sent: 'message', other: 'app_mention', throughApi: true },
        { vendor: 'slack chat', componentId: 'slack.slack_chat_trigger', send: slack, before: supplySecret, sent: 'message', other: 'app_mention', throughApi: true },
        { vendor: 'github', componentId: 'github.github_webhook_trigger', send: github, before: secretOfGithub, sent: 'issues.opened', other: 'push' },
      ])('$vendor', async ({ componentId, send, before, sent, other, throughApi = false }) => {
        const vertexId = `sel-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const eventId = `ev-${vertexId}`;
        // The canvas offers no event types for Slack: they can only be set through the API.
        const choose = async (eventTypes: string[]): Promise<void> => {
          if (throughApi) await request(httpServer(app)).patch(`${flowUrl()}/triggers/${triggerId}`).set('Authorization', `Bearer ${publisher.accessToken}`).send({ config: { eventTypes } }).expect(200);
          else await save(vertexId, { componentId, eventTypes });
        };
        const triggerId = await save(vertexId, { componentId });
        await choose([other]);
        await publish();
        await before(triggerId);
        const run = () => ds.getRepository(FlowRun).findOneBy({ organizationId: org.org.organizationId, triggerId });
        const ok = (res: request.Response): void => expect({ sent: res.status < 300, status: res.status }).toEqual({ sent: true, status: res.status });

        ok(await send(triggerId, eventId));
        // Selected in the draft only.
        if (!throughApi) await choose([sent]);
        ok(await send(triggerId, eventId));
        expect(await run()).toBeNull();

        // The vendor sends the same event again once it is selected.
        if (throughApi) await choose([sent]);
        else await publish();
        ok(await send(triggerId, eventId));
        const started = await run();
        expect(started).not.toBeNull();

        const list = await request(httpServer(app)).get(`${flowUrl()}/triggers/${triggerId}/deliveries`).set('Authorization', `Bearer ${publisher.accessToken}`).expect(200);
        expect(jsonBody<{ deliveries: Array<Record<string, unknown>> }>(list).deliveries.map((d) => [d['result'], d['eventType'], d['flowRunId']])).toEqual([
          ['ACCEPTED', sent, started!.flowRunId],
          ['EVENT_NOT_SELECTED', sent, null],
          ['EVENT_NOT_SELECTED', sent, null],
        ]);

        // Its step is not in the published version any more: refused, as at the general address (svc-1006-06).
        const { publishedVersionId } = await ds.getRepository(Flow).findOneByOrFail({ flowId: org.flow.flowId, organizationId: org.org.organizationId });
        const { data } = await ds.getRepository(FlowVersion).findOneByOrFail({ flowVersionId: publishedVersionId! });
        await ds.getRepository(FlowVersion).update({ flowVersionId: publishedVersionId! }, { data: { ...data, nodes: data.nodes.filter((n) => n.id !== vertexId) } as never });
        await send(triggerId, `${eventId}-2`).expect(401);
        expect(await ds.getRepository(FlowRun).countBy({ organizationId: org.org.organizationId, triggerId })).toBe(1);
        const [newest] = await ds.getRepository(WebhookDelivery).find({ where: { triggerId }, order: { receivedAt: 'DESC' }, take: 1 });
        expect([newest.result, newest.status, newest.verified, newest.eventType]).toEqual(['TRIGGER_UNPUBLISHED', 404, true, sent]);
      });

      // svc-1007-01
      it('the same event of GitHub or Stripe starts no second run three days later, and another one does', async () => {
        const vertexIds = ['gh', 'st'].map((v) => `days-${v}-${Date.now()}`);
        const data = { [vertexIds[0]]: 'github.github_webhook_trigger', [vertexIds[1]]: 'stripe.stripe_events_trigger' };
        const nodes = Object.entries(data).map(([id, componentId]) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId } }));
        await request(httpServer(app))
          .patch(flowUrl())
          .set('Authorization', `Bearer ${publisher.accessToken}`)
          .send({ data: { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } } })
          .expect(200);
        const [githubId, stripeId] = await Promise.all(vertexIds.map(async (vertexId) => (await ds.getRepository(Trigger).findOneByOrFail({ organizationId: org.org.organizationId, vertexId })).triggerId));
        await secretOfGithub(githubId);
        await supplySecret(stripeId);
        await publish();
        const stripe = (id: string, pending: number): request.Test => {
          const body = JSON.stringify({ id, object: 'event', type: 'charge.succeeded', pending_webhooks: pending, data: { object: { id: 'ch_1', object: 'charge' } } });
          const t = Math.floor(Date.now() / 1000);
          return request(httpServer(app))
            .post(`/webhooks/${org.flow.flowId}/${stripeId}`)
            .set('Content-Type', 'application/json')
            .set('Stripe-Signature', `t=${t},v1=${mac(`${t}.${body}`).digest('hex')}`)
            .send(body);
        };
        const runs = (triggerId: string) => ds.getRepository(FlowRun).countBy({ organizationId: org.org.organizationId, triggerId });

        await github(githubId, 'gh-1').expect(204);
        const first = await stripe('evt_1', 1).expect(202);
        await ds.query(`UPDATE "webhook_deliveries" SET "receivedAt" = "receivedAt" - interval '3 days' WHERE "triggerId" = ANY($1)`, [[githubId, stripeId]]);

        await github(githubId, 'gh-1').expect(204);
        const again = await stripe('evt_1', 0).expect(202);
        expect(jsonBody<{ flowRunId: string }>(again).flowRunId).toBe(jsonBody<{ flowRunId: string }>(first).flowRunId);
        expect([await runs(githubId), await runs(stripeId)]).toEqual([1, 1]);

        await github(githubId, 'gh-2').expect(204);
        await stripe('evt_2', 1).expect(202);
        expect([await runs(githubId), await runs(stripeId)]).toEqual([2, 2]);
      });

      it('a wrong signature is counted, and a trigger that is switched off says so', async () => {
        const triggerId = await save(`off-${Date.now()}`, { componentId: 'zendesk.zendesk_events_trigger' });
        await publish();
        await zendesk(triggerId, 'e1').expect(401);
        await supplySecret(triggerId);
        await zendesk(triggerId, 'e1').set('X-Zendesk-Webhook-Signature', 'd3Jvbmc=').expect(401);
        await ds.getRepository(Trigger).update({ triggerId }, { enabled: false });
        await zendesk(triggerId, 'e1').expect(410);
        const list = await request(httpServer(app)).get(`${flowUrl()}/triggers/${triggerId}/deliveries`).set('Authorization', `Bearer ${publisher.accessToken}`).expect(200);
        const { deliveries, unverified } = jsonBody<{ deliveries: Array<Record<string, unknown>>; unverified: Array<Record<string, unknown>> }>(list);
        expect(deliveries.map((d) => d['result'])).toEqual(['TRIGGER_DISABLED']);
        expect(unverified.map((d) => [d['result'], d['count']])).toEqual([
          ['SIGNATURE_INVALID', 1],
          ['ERROR', 1],
        ]);
      });
    });
  });
});
