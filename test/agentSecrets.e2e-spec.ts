/**
 * Saved secrets for runs on on-prem agents (svc-003-03): the whole app against real
 * Postgres, Redis and Vault. Only the encryption is a stand-in, which is none.
 */
import { generateKeyPairSync, type KeyObject, randomBytes, randomUUID, sign } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Redis } from 'ioredis';
import request, { type Response } from 'supertest';
import { DataSource } from 'typeorm';
import {
  Agent,
  AgentSecretDelivery,
  AgentStatusENUM,
  FlowRun,
  FlowRunKindENUM,
  type FlowGraph,
  Organization,
  PermissionENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  SecretAccessLog,
  SecretKindENUM,
  SecretMadeForENUM,
  SecretRef,
} from '@kineticflux/shared-dto';
import { AGENT_PROOF_HEADER, AGENT_PUBLIC_KEY_HEADER, AGENT_SECRETS_HEADER, agentEnrolmentText, agentReplyContext, agentSigningText } from '@kineticflux/shared-dto/agents/agentSecrets';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { AgentsModule } from '../src/agents/agents.module.js';
import { AgentReplySealer, agentReplySuite, HpkeAgentReplySealer } from '../src/agents/services/agentReplySealer.service.js';
import { requestRunCancel } from '../src/shared/runCancelRequest.js';
import { VaultLockService } from '../src/orgVault/services/vaultLock.service.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser, deleteBootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, type SeededFixture, seedOrgAndFlow } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { isVaultE2EEnabled } from './helpers/vaultTestcontainer.js';

const VALUE = 'marker-Zq83kfTTsecretvalue';
const CONNECTION_VALUE = 'marker-connection-9vXw2';
const WITH_SECRET = 'auth0.auth0_create_user';

/** NOT ENCRYPTION. Shows what was sent, and what a real one would be bound to. */
class ReadableSealer extends AgentReplySealer {
  available = true;
  beforeSealing: () => Promise<void> = () => Promise.resolve();
  /** The one of the app, for the test that opens its replies. */
  real?: HpkeAgentReplySealer;
  assertUsable(replyKey: string): Promise<void> {
    return this.real ? this.real.assertUsable(replyKey) : Promise.resolve();
  }
  async seal(replyKey: string, context: string, plaintext: string) {
    await this.beforeSealing();
    if (this.real) return this.real.seal(replyKey, context, plaintext);
    return { enc: 'NOT-ENCRYPTED', ciphertext: Buffer.from(JSON.stringify({ replyKey, context, plaintext })).toString('base64url') };
  }
}

interface Key {
  publicKey: string;
  privateKey: KeyObject;
}
const newKey = (): Key => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ format: 'jwk' }).x!, privateKey };
};
const signed = (key: Key, text: string) => sign(null, Buffer.from(text), key.privateKey).toString('base64url');

interface TestAgent {
  agentId: string;
  sessionToken: string;
  key: Key;
}

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('saved secrets for on-prem agents (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  const sealer = new ReadableSealer();
  const emitted: Array<[string, unknown]> = [];

  let mine: SeededFixture;
  let other: SeededFixture;
  let admin: BootstrappedUser;
  let otherAdmin: BootstrappedUser;
  let agent: TestAgent;
  let otherAgent: TestAgent;
  let secretRefId: string;

  const orgId = () => mine.org.organizationId;
  const api = (path: string, user = admin) => ({
    get: () =>
      request(httpServer(app))
        .get(`/organizations/${user === otherAdmin ? other.org.organizationId : orgId()}${path}`)
        .set('Authorization', `Bearer ${user.accessToken}`),
    post: (body: object) =>
      request(httpServer(app))
        .post(`/organizations/${user === otherAdmin ? other.org.organizationId : orgId()}${path}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send(body),
    delete: () =>
      request(httpServer(app))
        .delete(`/organizations/${user === otherAdmin ? other.org.organizationId : orgId()}${path}`)
        .set('Authorization', `Bearer ${user.accessToken}`),
    put: (body: object) =>
      request(httpServer(app))
        .put(`/organizations/${user === otherAdmin ? other.org.organizationId : orgId()}${path}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send(body),
  });

  const registerAgent = async (user: BootstrappedUser, key: Key | undefined): Promise<TestAgent> => {
    const created = await api('/agents', user).post({ name: 'warehouse' }).expect(201);
    const { agentId, registrationToken } = jsonBody<{ agentId: string; registrationToken: string }>(created);
    const registering = request(httpServer(app)).post('/agent/register');
    if (key) registering.set(AGENT_PUBLIC_KEY_HEADER, key.publicKey);
    const registered = await registering.send({ agentId, registrationToken }).expect(201);
    return { agentId, sessionToken: jsonBody<{ sessionToken: string }>(registered).sessionToken, key: key ?? newKey() };
  };

  const graphWith = (password: unknown, more: object = {}): FlowGraph => ({
    nodes: [{ id: 'step', type: 'component', position: { x: 0, y: 0 }, data: { componentId: WITH_SECRET, label: 'Add the user', password, ...more } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  const newRun = async (flowSnapshot: FlowGraph, more: Partial<FlowRun> = {}, whose = { fixture: mine, agent }): Promise<string> => {
    const repo = ds.getRepository(FlowRun);
    const run = await repo.save(
      repo.create({
        flowId: whose.fixture.flow.flowId,
        organizationId: whose.fixture.org.organizationId,
        status: RunStatusENUM.QUEUED,
        executionTargetAgentId: whose.agent.agentId,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot,
        ...more,
      } as Partial<FlowRun>),
    );
    return run.flowRunId;
  };

  const claim = (flowRunId: string, by = agent, headers: Record<string, string> = { [AGENT_SECRETS_HEADER]: '1' }) => request(httpServer(app)).post(`/agent/runs/${flowRunId}/start`).set('Authorization', `Bearer ${by.sessionToken}`).set(headers).send({});

  const claimed = async (graph = graphWith(secretRefId), more: Partial<FlowRun> = {}) => {
    const flowRunId = await newRun(graph, more);
    await claim(flowRunId).expect(204);
    return flowRunId;
  };

  const proofFor = (flowRunId: string, { by = agent, attempt = 1, connectorInstanceId }: { by?: TestAgent; attempt?: number; connectorInstanceId?: string } = {}) => {
    const what = { attempt, nonce: randomBytes(16).toString('base64url'), replyKey: randomBytes(32).toString('base64url') };
    return { ...what, signature: signed(by.key, agentSigningText({ ...what, agentId: by.agentId, flowRunId, connectorInstanceId })) };
  };

  const ask = (flowRunId: string, proof: object = proofFor(flowRunId), by = agent) => request(httpServer(app)).post(`/agent/runs/${flowRunId}/secrets`).set('Authorization', `Bearer ${by.sessionToken}`).send(proof);

  const opened = (res: Response) => JSON.parse(Buffer.from(jsonBody<{ ciphertext: string }>(res).ciphertext, 'base64url').toString()) as { replyKey: string; context: string; plaintext: string };
  const secretsIn = (res: Response) => (JSON.parse(opened(res).plaintext) as { secrets: Record<string, string> }).secrets;
  const runRow = (flowRunId: string) => ds.getRepository(FlowRun).findOneOrFail({ where: { flowRunId, organizationId: orgId() } });
  const logsOf = (flowRunId: string) => ds.getRepository(SecretAccessLog).find({ where: { flowRunId, organizationId: orgId() } });

  const expectRefused = async (res: Response, status: number, code: string, flowRunId: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code });
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
    const logs = await logsOf(flowRunId);
    expect(logs.at(-1)).toMatchObject({ actorType: 'AGENT', succeeded: false, errorReason: code });
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AgentReplySealer)
      .useValue(sealer)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(module.get(GlobalExceptionFilter, { strict: false }));
    await app.init();
    ds = module.get(getDataSourceToken());
    const jwt = module.get(JwtService);
    // The emitter below KFEventEmitterV2, of which several modules make their own.
    module.get(EventEmitter2).onAny((name, payload) => {
      emitted.push([String(name), payload]);
    });

    mine = await seedOrgAndFlow(ds);
    other = await seedOrgAndFlow(ds);
    const perms = [
      PermissionENUM.AGENT_CREATE,
      PermissionENUM.AGENT_READ,
      PermissionENUM.AGENT_UPDATE,
      PermissionENUM.AGENT_DELETE,
      PermissionENUM.SECRET_MANAGE,
      PermissionENUM.MANAGE_ORG_VAULT,
      PermissionENUM.FLOW_EDIT,
      PermissionENUM.FLOW_READ,
      PermissionENUM.FLOW_EXECUTE,
    ];
    admin = await bootstrapTestUser(ds, orgId(), jwt, perms);
    otherAdmin = await bootstrapTestUser(ds, other.org.organizationId, jwt, perms);
    for (const user of [admin, otherAdmin]) {
      await api('/vault/initialize', user)
        .post({ recovery: { totalShares: 5, threshold: 3 } })
        .expect(201);
    }
    agent = await registerAgent(admin, newKey());
    otherAgent = await registerAgent(otherAdmin, newKey());
    await api('/agents/secret-delivery').put({ enabled: true }).expect(200);
    await api('/agents/secret-delivery', otherAdmin).put({ enabled: true }).expect(200);
    const created = await api('/secret-refs').post({ name: 'Warehouse password', kind: SecretKindENUM.GENERIC, value: VALUE, allowedOnAgents: true }).expect(201);
    secretRefId = jsonBody<{ secretRefId: string }>(created).secretRefId;
  }, 120_000);

  afterEach(async () => {
    sealer.available = true;
    sealer.real = undefined;
    sealer.beforeSealing = () => Promise.resolve();
    await ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: true });
    await ds.getRepository(SecretRef).update({ secretRefId, organizationId: orgId() }, { allowedOnAgents: true, isActive: true });
    await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { status: AgentStatusENUM.ACTIVE, publicKey: agent.key.publicKey });
  });

  afterAll(async () => {
    if (!app) return;
    for (const [fixture, user] of [
      [mine, admin],
      [other, otherAdmin],
    ] as const) {
      const { organizationId } = fixture.org;
      await ds.getRepository(FlowRun).delete({ organizationId });
      await ds.query(`UPDATE "flows" SET "executionTargetAgentId" = NULL WHERE "organizationId" = $1`, [organizationId]);
      await ds.query(`DELETE FROM "connector_instances" WHERE "organizationId" = $1`, [organizationId]);
      await ds.getRepository(AgentSecretDelivery).delete({ organizationId });
      await ds.getRepository(Agent).delete({ organizationId });
      await ds.query(`DELETE FROM "org_vault_recovery_shares" WHERE "organizationId" = $1`, [organizationId]);
      await ds.query(`DELETE FROM "organization_vaults" WHERE "organizationId" = $1`, [organizationId]);
      await deleteBootstrappedUser(ds, user);
      await deleteSeededOrg(ds, organizationId);
    }
    await app.close();
  });

  it('sends the secrets of the graph, bound to the request, and says so in the log first', async () => {
    const flowRunId = await claimed();
    const proof = proofFor(flowRunId);
    let logged = 0;
    sealer.beforeSealing = async () => {
      logged = (await logsOf(flowRunId)).length;
    };
    const res = await ask(flowRunId, proof).expect(200);
    expect(secretsIn(res)).toEqual({ [secretRefId]: VALUE });
    expect(opened(res)).toMatchObject({ replyKey: proof.replyKey, context: agentReplyContext({ ...proof, agentId: agent.agentId, flowRunId }) });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(logged).toBe(1);
    expect(await logsOf(flowRunId)).toEqual([expect.objectContaining({ actorType: 'AGENT', actorId: agent.agentId, secretRefId, succeeded: true, ipAddress: expect.stringMatching(/127\.0\.0\.1|::1/) as string })]);
  });

  it('encrypts them to the key of the request, so that the reply to one request opens no other (D95)', async () => {
    sealer.real = new HpkeAgentReplySealer();
    const suite = agentReplySuite();
    const flowRunId = await claimed();
    const askEncrypted = async () => {
      const pair = await suite.GenerateKeyPair();
      const what = { attempt: 1, nonce: randomBytes(16).toString('base64url'), replyKey: Buffer.from(await suite.SerializePublicKey(pair.publicKey)).toString('base64url') };
      const toSign = { ...what, agentId: agent.agentId, flowRunId };
      const res = await ask(flowRunId, { ...what, signature: signed(agent.key, agentSigningText(toSign)) }).expect(200);
      expect(res.text).not.toContain(VALUE);
      const { enc, ciphertext } = jsonBody<{ enc: string; ciphertext: string }>(res);
      return { pair, sealed: [Buffer.from(enc, 'base64url'), Buffer.from(ciphertext, 'base64url')] as const, info: Buffer.from(agentReplyContext(toSign)) };
    };
    const [one, two] = [await askEncrypted(), await askEncrypted()];
    expect(JSON.parse(Buffer.from(await suite.Open(one.pair, ...one.sealed, { info: one.info })).toString())).toEqual({ secrets: { [secretRefId]: VALUE } });
    await expect(suite.Open(two.pair, ...one.sealed, { info: two.info })).rejects.toThrow();
    await expect(suite.Open(one.pair, ...one.sealed, { info: two.info })).rejects.toThrow();
  });

  it('the app encrypts, but only for an organization that has turned the delivery on: a new one has not (D95)', async () => {
    expect(Reflect.getMetadata('providers', AgentsModule)).toContainEqual({ provide: AgentReplySealer, useClass: HpkeAgentReplySealer });
    const fresh = await seedOrgAndFlow(ds, { flowGraph: { nodes: [], edges: [] } });
    try {
      expect(await ds.getRepository(Organization).findOneByOrFail({ organizationId: fresh.org.organizationId })).toMatchObject({ agentSecretsEnabled: false });
    } finally {
      await deleteSeededOrg(ds, fresh.org.organizationId);
    }
  });

  it('lists what the agent has received, with names and without values', async () => {
    const flowRunId = await claimed();
    await ask(flowRunId).expect(200);
    const res = await api(`/agents/${agent.agentId}/delivered-secrets`).get().expect(200);
    expect(res.body).toEqual([expect.objectContaining({ secretRefId, name: 'Warehouse password', lastFlowRunId: flowRunId })]);
    expect(res.text).not.toContain(VALUE);
    expect((await api(`/agents/${agent.agentId}/delivered-secrets`, otherAdmin).get().expect(200)).body).toEqual([]);
  });

  describe('who asks', () => {
    it('refuses an agent of another organization, whatever it signs', async () => {
      const flowRunId = await claimed();
      const res = await ask(flowRunId, proofFor(flowRunId, { by: otherAgent }), otherAgent);
      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({ code: 'RUN_NOT_CLAIMED' });
      expect((await runRow(flowRunId)).status).toBe(RunStatusENUM.RUNNING);
    });

    it.each([
      ['another key', (id: string) => proofFor(id, { by: { ...agent, key: newKey() } })],
      ['a signature for another run', () => proofFor(randomUUID())],
      ['a signature for the credentials of a connection', (id: string) => proofFor(id, { connectorInstanceId: randomUUID() })],
      ['another reply key than the signed one', (id: string) => ({ ...proofFor(id), replyKey: randomBytes(32).toString('base64url') })],
      ['another attempt than the signed one', (id: string) => ({ ...proofFor(id), attempt: 2 })],
    ])('refuses %s, and the run goes on', async (_what, proof) => {
      const flowRunId = await claimed();
      await expectRefused(await ask(flowRunId, proof(flowRunId)), 409, 'BAD_SIGNATURE', flowRunId);
      expect((await runRow(flowRunId)).status).toBe(RunStatusENUM.RUNNING);
    });

    it('refuses an agent that was revoked in the middle of a run, also where its login is still cached', async () => {
      const flowRunId = await claimed();
      await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { status: AgentStatusENUM.REVOKED });
      await ask(flowRunId).expect(401);
      expect(await logsOf(flowRunId)).toEqual([]);
    });

    it.each([
      ['the agent is revoked', 401, () => ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { status: AgentStatusENUM.REVOKED })],
      ['the switch is turned off', 409, () => ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: false })],
      ['the secret is forbidden', 409, () => ds.getRepository(SecretRef).update({ secretRefId, organizationId: orgId() }, { allowedOnAgents: false })],
    ])('sends nothing when %s while the values are read', async (_what, status, change) => {
      const flowRunId = await claimed();
      sealer.beforeSealing = async () => {
        await change();
      };
      const res = await ask(flowRunId);
      expect(res.status).toBe(status);
      expect(res.body).not.toHaveProperty('ciphertext');
    });
  });

  describe('for which run', () => {
    it('refuses a run that another agent has taken over', async () => {
      const flowRunId = await claimed();
      await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { workerId: `agent:${randomUUID()}` });
      await expectRefused(await ask(flowRunId), 410, 'RUN_NOT_CLAIMED', flowRunId);
    });

    it.each([
      ['is not claimed yet', { status: RunStatusENUM.QUEUED }],
      ['has ended', { status: RunStatusENUM.SUCCEEDED }],
      ['is at another attempt', { attempt: 2 }],
      ['was claimed more than two minutes ago', { startedAt: new Date(Date.now() - 121_000) }],
      ['is for another agent now', { executionTargetAgentId: randomUUID() }],
    ])('refuses a run that %s', async (_what, change) => {
      const flowRunId = await claimed();
      await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, change);
      await expectRefused(await ask(flowRunId), 410, 'RUN_NOT_CLAIMED', flowRunId);
    });

    it('refuses the same request once more', async () => {
      const flowRunId = await claimed();
      const proof = proofFor(flowRunId);
      await ask(flowRunId, proof).expect(200);
      await expectRefused(await ask(flowRunId, proof), 409, 'ALREADY_DELIVERED', flowRunId);
    });

    it('delivers three times per attempt, also when all requests come at once', async () => {
      const flowRunId = await claimed();
      const statuses = (await Promise.all(Array.from({ length: 6 }, () => ask(flowRunId)))).map((r) => r.status);
      expect(statuses.sort()).toEqual([200, 200, 200, 409, 409, 409]);
    });
  });

  it.each(['before it asks', 'while the values are read'])('sends nothing when the run is stopped %s, and ends the run (svc-998-02)', async (when) => {
    const flowRunId = await claimed();
    const redis = new Redis(process.env.REDIS_URL!);
    const stop = async () => void (await requestRunCancel(redis, flowRunId, admin.user.userId));
    if (when === 'before it asks') await stop();
    else sealer.beforeSealing = stop;
    emitted.length = 0;
    const res = await ask(flowRunId);
    await redis.quit();
    expect(res.status).toBe(410);
    expect(res.body).toEqual(expect.not.objectContaining({ ciphertext: expect.anything() as unknown }));
    expect((await runRow(flowRunId)).status).toBe(RunStatusENUM.CANCELLED);
    // Stopped before: the vault is not even asked.
    if (when === 'before it asks') expect(await logsOf(flowRunId)).toEqual([expect.objectContaining({ succeeded: false })]);
    expect(emitted.filter(([name]) => name.startsWith('run.'))).toEqual([['run.cancelled', expect.objectContaining({ flowRunId, actorUserId: admin.user.userId })]]);
  });

  it('counts the deliveries of a run one request after another', async () => {
    const flowRunId = await claimed();
    const holding = ds.createQueryRunner();
    await holding.startTransaction();
    try {
      await holding.query(`SELECT 1 FROM "flow_runs" WHERE "flowRunId" = $1 FOR UPDATE`, [flowRunId]);
      let answered = false;
      const asking = ask(flowRunId).then((res) => {
        answered = true;
        return res.status;
      });
      await new Promise((r) => setTimeout(r, 1_000));
      expect(answered).toBe(false);
      await holding.commitTransaction();
      expect(await asking).toBe(200);
    } finally {
      if (holding.isTransactionActive) await holding.rollbackTransaction();
      await holding.release();
    }
  });

  describe('which secrets', () => {
    const newSecret = async (row: { allowedOnAgents?: boolean; isActive?: boolean; madeFor?: SecretMadeForENUM }, user = admin): Promise<string> => {
      const created = await api('/secret-refs', user)
        .post({ name: `s-${randomUUID()}`, kind: SecretKindENUM.GENERIC, value: VALUE, allowedOnAgents: true })
        .expect(201);
      const id = jsonBody<{ secretRefId: string }>(created).secretRefId;
      if (Object.keys(row).length > 0) await ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: user === admin ? orgId() : other.org.organizationId }, row);
      return id;
    };
    /** Claimed with a good secret, then with this one in the graph: the claim refuses it already. */
    const withSecret = async (password: unknown) => {
      const flowRunId = await claimed();
      await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { flowSnapshot: graphWith(password) as never });
      return flowRunId;
    };

    it.each([
      ['not allowed on agents', { allowedOnAgents: false }, 'SECRET_NOT_ALLOWED', /^Secret s-.* is not allowed on agents\. Ask someone who manages secrets\.$/],
      ['made for billing', { madeFor: SecretMadeForENUM.BILLING }, 'SECRET_NOT_ALLOWED', /is not allowed on agents/],
      ['made for the Assist of a person', { madeFor: SecretMadeForENUM.ASSIST_USER }, 'SECRET_NOT_ALLOWED', /is not allowed on agents/],
      ['made for the Assist of the organization', { madeFor: SecretMadeForENUM.ASSIST_ORG }, 'SECRET_NOT_ALLOWED', /is not allowed on agents/],
      ['the token of a connection', { madeFor: SecretMadeForENUM.OAUTH }, 'SECRET_NOT_ALLOWED', /is not allowed on agents/],
      ['turned off', { isActive: false }, 'SECRET_UNAVAILABLE', /^Step Add the user uses a secret that was deleted or turned off\.$/],
    ])('refuses one that is %s, and ends the run with a message for the app', async (_what, row, code, message) => {
      const flowRunId = await withSecret(await newSecret(row));
      const res = await ask(flowRunId);
      await expectRefused(res, 409, code, flowRunId);
      expect(res.text).not.toMatch(/Add the user|s-[0-9a-f]/);
      expect(await runRow(flowRunId)).toMatchObject({ status: RunStatusENUM.FAILED, error: { type: 'secret_unavailable', message: expect.stringMatching(message) as string } });
    });

    it('refuses one of another organization', async () => {
      const flowRunId = await withSecret(await newSecret({}, otherAdmin));
      await expectRefused(await ask(flowRunId), 409, 'SECRET_UNAVAILABLE', flowRunId);
    });

    it('refuses what somebody has typed in, without repeating it', async () => {
      const flowRunId = await withSecret('typed-in-password');
      const res = await ask(flowRunId);
      await expectRefused(res, 409, 'SECRET_UNAVAILABLE', flowRunId);
      expect(JSON.stringify([res.body, (await runRow(flowRunId)).error, await logsOf(flowRunId)])).not.toContain('typed-in-password');
    });

    it('never sends one that is only an id in another field', async () => {
      const unrelated = await newSecret({});
      const flowRunId = await claimed(graphWith(secretRefId, { email: unrelated, componentName: unrelated }));
      expect(Object.keys(secretsIn(await ask(flowRunId).expect(200)))).toEqual([secretRefId]);
    });

    it('sends all or none', async () => {
      const graph = graphWith(secretRefId);
      const forbidden = await newSecret({ allowedOnAgents: false });
      graph.nodes.push({ ...graph.nodes[0], id: 'second', data: { ...graph.nodes[0].data, password: forbidden } });
      const flowRunId = await claimed();
      await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { flowSnapshot: graph as never });
      await expectRefused(await ask(flowRunId), 409, 'SECRET_NOT_ALLOWED', flowRunId);
    });

    it('leaves out the steps that a partial run does not execute', async () => {
      const graph = graphWith(secretRefId);
      graph.nodes.push({ ...graph.nodes[0], id: 'after', data: { ...graph.nodes[0].data, password: await newSecret({ allowedOnAgents: false }) } });
      graph.edges.push({ id: 'e', source: 'step', target: 'after' });
      const flowRunId = await claimed(graph, { kind: FlowRunKindENUM.PARTIAL, targetVertexId: 'step' });
      expect(Object.keys(secretsIn(await ask(flowRunId).expect(200)))).toEqual([secretRefId]);
    });

    it('sends nothing when the log cannot be written', async () => {
      const flowRunId = await claimed();
      await ds.query(`CREATE FUNCTION refuse_agent_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'log is full'; END $$`);
      await ds.query(`CREATE TRIGGER refuse_agent_log BEFORE INSERT ON secret_access_logs FOR EACH ROW WHEN (NEW."flowRunId" IS NOT NULL) EXECUTE FUNCTION refuse_agent_log()`);
      try {
        const res = await ask(flowRunId);
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(res.text).not.toContain('ciphertext');
      } finally {
        await ds.query(`DROP TRIGGER refuse_agent_log ON secret_access_logs`);
        await ds.query(`DROP FUNCTION refuse_agent_log()`);
      }
    });
  });

  describe('older agents', () => {
    it('ends the run at the claim when the agent does not say that it can fetch secrets', async () => {
      const flowRunId = await newRun(graphWith(secretRefId));
      const res = await claim(flowRunId, agent, {});
      expect(res.status).toBe(410);
      expect(await runRow(flowRunId)).toMatchObject({ status: RunStatusENUM.FAILED, error: { message: 'This flow uses saved secrets. Update agent warehouse and enrol it again.' } });
      expect(emitted).toContainEqual(['run.failed', expect.objectContaining({ flowRunId, organizationId: orgId() })]);
    });

    it('does not mind them for a flow without secrets', async () => {
      const flowRunId = await newRun({ nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
      await claim(flowRunId, agent, {}).expect(204);
    });

    it('never puts a value into the snapshot', async () => {
      const flowRunId = await claimed();
      const res = await request(httpServer(app)).get(`/agent/runs/${flowRunId}/snapshot`).set('Authorization', `Bearer ${agent.sessionToken}`).expect(200);
      expect(res.body).toMatchObject({ resolvedSecrets: {} });
      expect(res.text).not.toContain(VALUE);
    });
  });

  describe('the start of a run', () => {
    const startPartial = async () => {
      await ds.query(`UPDATE "flow_versions" SET "data" = $1 WHERE "flowVersionId" = $2 AND "organizationId" = $3`, [JSON.stringify(graphWith(secretRefId)), mine.flow.draftVersionId, orgId()]);
      await ds.query(`UPDATE "flows" SET "executionTargetAgentId" = $1 WHERE "flowId" = $2 AND "organizationId" = $3`, [agent.agentId, mine.flow.flowId, orgId()]);
      return api(`/flows/${mine.flow.flowId}/runs`).post({});
    };

    it('is refused while the switch is off', async () => {
      await ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: false });
      const before = await ds.getRepository(FlowRun).countBy({ organizationId: orgId() });
      const res = await startPartial();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'AGENT_SECRETS_OFF' });
      expect(await ds.getRepository(FlowRun).countBy({ organizationId: orgId() })).toBe(before);
    });

    it('is refused while the agent has no key', async () => {
      await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { publicKey: null });
      const res = await startPartial();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'AGENT_NOT_ENROLLED', message: 'This flow uses saved secrets. Update agent warehouse and enrol it again.' });
    });

    it('goes on when the agent may have everything', async () => {
      const res = await startPartial();
      expect([200, 201, 202]).toContain(res.status);
    });
  });

  let connectorInstanceId: string;
  describe('the credentials of a connection', () => {
    let connectionSecretId: string;
    let flowRunId: string;
    const askFor = (proof?: object, by = agent) => {
      const req = request(httpServer(app)).post(`/agent/runs/${flowRunId}/resolve-credentials`).set('Authorization', `Bearer ${by.sessionToken}`);
      if (proof) req.set(AGENT_PROOF_HEADER, Buffer.from(JSON.stringify(proof)).toString('base64url'));
      return req.send({ connectorInstanceId });
    };

    beforeAll(async () => {
      // Not allowed on agents: that is about steps, not about connections.
      const secret = await api('/secret-refs')
        .post({ name: 'web token', kind: SecretKindENUM.GENERIC, value: JSON.stringify({ token: CONNECTION_VALUE }) })
        .expect(201);
      connectionSecretId = jsonBody<{ secretRefId: string }>(secret).secretRefId;
      const [connector] = await ds.query<Array<{ connectorId: string }>>(`SELECT "connectorId" FROM "connectors" WHERE "vendor" = 'generic_http' LIMIT 1`);
      const [row] = await ds.query<Array<{ connectorInstanceId: string }>>(
        `INSERT INTO "connector_instances" ("organizationId", "connectorId", "name", "authType", "secretRefId", "metadata") VALUES ($1, $2, 'web', 'BEARER', $3, '{"baseUrl":"https://8.8.8.8"}') RETURNING "connectorInstanceId"`,
        [orgId(), connector.connectorId, connectionSecretId],
      );
      connectorInstanceId = row.connectorInstanceId;
    });
    beforeEach(async () => {
      flowRunId = await claimed(graphWith(secretRefId, { connection: connectorInstanceId }));
    });

    it('come encrypted to an agent that signs', async () => {
      const res = await askFor(proofFor(flowRunId, { connectorInstanceId })).expect(200);
      expect(JSON.parse(opened(res).plaintext)).toMatchObject({ authType: 'BEARER', creds: { token: CONNECTION_VALUE } });
      expect(await logsOf(flowRunId)).toEqual([expect.objectContaining({ actorType: 'AGENT', secretRefId: connectionSecretId, succeeded: true })]);
    });

    it('do not come to somebody who has only the token of an agent with a key', async () => {
      await expectRefused(await askFor(), 409, 'BAD_SIGNATURE', flowRunId);
    });

    it('refuse a proof that cannot be read, and one for another connection', async () => {
      await request(httpServer(app)).post(`/agent/runs/${flowRunId}/resolve-credentials`).set('Authorization', `Bearer ${agent.sessionToken}`).set(AGENT_PROOF_HEADER, 'xx').send({ connectorInstanceId }).expect(400);
      await expectRefused(await askFor(proofFor(flowRunId, { connectorInstanceId: randomUUID() })), 409, 'BAD_SIGNATURE', flowRunId);
    });

    it.each([
      ['has no key yet', () => ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { publicKey: null })],
      ['belongs to an organization that sends no secrets', () => ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: false })],
    ])('come as before to an agent that %s', async (_what, change) => {
      await change();
      expect((await askFor().expect(200)).body).toMatchObject({ authType: 'BEARER', creds: { token: CONNECTION_VALUE } });
    });

    it.each([true, false])('come only while the run goes on (with the switch: %s)', async (enabled) => {
      await ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: enabled });
      await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { status: RunStatusENUM.SUCCEEDED });
      const res = await askFor(enabled ? proofFor(flowRunId, { connectorInstanceId }) : undefined);
      expect([404, 410]).toContain(res.status);
    });

    it.each([
      ['the run has ended', 410, () => ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { status: RunStatusENUM.CANCELLED })],
      ['another agent has taken the run over', 410, () => ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId() }, { workerId: `agent:${randomUUID()}` })],
      ['the connection is given another secret', 503, () => ds.query(`UPDATE "connector_instances" SET "secretRefId" = $2 WHERE "connectorInstanceId" = $1`, [connectorInstanceId, secretRefId])],
      ['the connection is deleted', 503, () => ds.query(`UPDATE "connector_instances" SET "deletedDate" = now() WHERE "connectorInstanceId" = $1`, [connectorInstanceId])],
    ])('do not come when %s while they are read (svc-998-03)', async (_what, status, change) => {
      sealer.beforeSealing = async () => {
        await change();
      };
      try {
        const res = await askFor(proofFor(flowRunId, { connectorInstanceId }));
        expect(res.status).toBe(status);
        expect(res.body).not.toHaveProperty('ciphertext');
      } finally {
        await ds.query(`UPDATE "connector_instances" SET "secretRefId" = $2, "deletedDate" = NULL WHERE "connectorInstanceId" = $1`, [connectorInstanceId, connectionSecretId]);
      }
    });

    it('do not come after a revoke', async () => {
      await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { status: AgentStatusENUM.REVOKED });
      await askFor(proofFor(flowRunId, { connectorInstanceId })).expect(401);
    });
  });

  describe('the key of an agent', () => {
    const enrol = (code: string, key: Key, by = agent, text = agentEnrolmentText(by.agentId, code, key.publicKey)) =>
      request(httpServer(app))
        .post('/agent/enrol')
        .set('Authorization', `Bearer ${by.sessionToken}`)
        .send({ enrolmentCode: code, publicKey: key.publicKey, signature: signed(key, text) });
    const newCode = async () => jsonBody<{ enrolmentCode: string }>(await api(`/agents/${agent.agentId}/enrolment-code`).post({}).expect(200)).enrolmentCode;
    const publicKeyNow = async () => (await ds.getRepository(Agent).findOneByOrFail({ agentId: agent.agentId, organizationId: orgId() })).publicKey;

    it('is enrolled with a code that works once', async () => {
      const key = newKey();
      const code = await newCode();
      const res = await enrol(code, key).expect(200);
      expect(await publicKeyNow()).toBe(key.publicKey);
      const shown = await api(`/agents/${agent.agentId}`).get().expect(200);
      expect(shown.body).toMatchObject({ keyFingerprint: jsonBody<{ keyFingerprint: string }>(res).keyFingerprint });
      expect(shown.text).not.toContain(key.publicKey);
      expect((await enrol(code, newKey())).body).toMatchObject({ code: 'ENROLMENT_CODE_INVALID' });
      expect(await publicKeyNow()).toBe(key.publicKey);
    });

    it('is enrolled once when two ask with one code at once', async () => {
      const code = await newCode();
      const answers = await Promise.all([1, 2, 3].map(() => enrol(code, newKey())));
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    });

    it('can be removed, also after a step back to an agent that does not sign (svc-998-05)', async () => {
      const code = await newCode();
      await api(`/agents/${agent.agentId}/key`, otherAdmin).delete().expect(404);
      await api(`/agents/${agent.agentId}/key`).delete().expect(204);
      expect((await api(`/agents/${agent.agentId}`).get()).body).toMatchObject({ keyFingerprint: null, keyEnrolledAt: null, status: 'ACTIVE' });
      expect(emitted.at(-1)).toEqual(['agent.key_removed', { agentId: agent.agentId, organizationId: orgId(), keyFingerprint: expect.stringMatching(/^SHA256:/) as string, actor: { userId: admin.user.userId } }]);
      // A code that was given out before does not bring one back.
      await enrol(code, newKey()).expect(409);
    });

    it('is not changed with a wrong code, the code of another agent, or a key that is not theirs', async () => {
      const code = await newCode();
      await enrol('a'.repeat(64), newKey()).expect(409);
      await enrol(code, newKey(), otherAgent).expect(409);
      await enrol(code, newKey(), agent, 'something else').expect(409);
      expect(await publicKeyNow()).toBe(agent.key.publicKey);
    });

    it('is not changed with a code that is too old', async () => {
      const code = await newCode();
      await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { enrolmentCodeExpiresAt: new Date(Date.now() - 1) });
      await enrol(code, newKey()).expect(409);
    });

    it('cannot be enrolled by an administrator of another organization', async () => {
      await api(`/agents/${agent.agentId}/enrolment-code`, otherAdmin).post({}).expect(404);
    });

    it('the switch says who has none', async () => {
      await ds.getRepository(Agent).update({ agentId: agent.agentId, organizationId: orgId() }, { publicKey: null });
      const res = await api('/agents/secret-delivery').get().expect(200);
      expect(res.body).toEqual({ enabled: true, available: true, agentsWithoutKey: [{ agentId: agent.agentId, name: 'warehouse' }] });
    });

    it('the switch stays off while nothing can be encrypted', async () => {
      await ds.getRepository(Organization).update({ organizationId: orgId() }, { agentSecretsEnabled: false });
      sealer.available = false;
      expect((await api('/agents/secret-delivery').put({ enabled: true })).body).toMatchObject({ code: 'AGENT_SECRETS_UNAVAILABLE' });
      expect((await api('/agents/secret-delivery').get()).body).toMatchObject({ enabled: false, available: false });
    });

    it('reads no value while nothing can be encrypted', async () => {
      const flowRunId = await claimed();
      sealer.available = false;
      const res = await ask(flowRunId);
      await expectRefused(res, 503, 'TRY_AGAIN', flowRunId);
      expect(res.headers['retry-after']).toBe('5');
      expect(await logsOf(flowRunId)).toHaveLength(1);
    });
  });

  describe('somebody who may change agents but not secrets (svc-998-01)', () => {
    let org: SeededFixture;
    let manager: BootstrappedUser;
    let clerk: BootstrappedUser;
    const call = (user: BootstrappedUser, method: 'post' | 'put' | 'delete' | 'get', path: string, body?: object) =>
      request(httpServer(app))[method](`/organizations/${org.org.organizationId}/agents${path}`).set('Authorization', `Bearer ${user.accessToken}`).send(body);
    const register = (created: Response, key: Key) =>
      request(httpServer(app))
        .post('/agent/register')
        .set(AGENT_PUBLIC_KEY_HEADER, key.publicKey)
        .send({ agentId: jsonBody<{ agentId: string }>(created).agentId, registrationToken: jsonBody<{ registrationToken: string }>(created).registrationToken });
    const keyOf = async (agentId: string) => (await ds.getRepository(Agent).findOneByOrFail({ agentId, organizationId: org.org.organizationId })).publicKey;

    beforeAll(async () => {
      org = await seedOrgAndFlow(ds);
      const agents = [PermissionENUM.AGENT_CREATE, PermissionENUM.AGENT_READ, PermissionENUM.AGENT_UPDATE, PermissionENUM.AGENT_DELETE];
      const jwt = app.get(JwtService, { strict: false });
      clerk = await bootstrapTestUser(ds, org.org.organizationId, jwt, agents);
      manager = await bootstrapTestUser(ds, org.org.organizationId, jwt, [...agents, PermissionENUM.SECRET_MANAGE]);
    });
    afterEach(async () => {
      await ds.getRepository(Agent).delete({ organizationId: org.org.organizationId });
    });
    afterAll(async () => {
      await deleteBootstrappedUser(ds, clerk);
      await deleteBootstrappedUser(ds, manager);
      await deleteSeededOrg(ds, org.org.organizationId);
    });

    it('makes agents as before, but their key does not count', async () => {
      const created = await call(clerk, 'post', '', { name: 'a' }).expect(201);
      const { agentId } = jsonBody<{ agentId: string }>(created);
      const registered = await register(created, newKey()).expect(201);
      // The agent then keeps no key, and works as one of before.
      expect(registered.body).not.toHaveProperty('keyFingerprint');
      expect(await keyOf(agentId)).toBeNull();
      await call(clerk, 'post', `/${agentId}/enrolment-code`).expect(403);
      await call(manager, 'post', `/${agentId}/enrolment-code`).expect(200);
    });

    it('takes the key from an agent whose registration token they replace', async () => {
      const { agentId } = jsonBody<{ agentId: string }>(await call(manager, 'post', '', { name: 'a' }).expect(201));
      await register(await call(clerk, 'post', `/${agentId}/regenerate-registration-token`).expect(200), newKey()).expect(201);
      expect(await keyOf(agentId)).toBeNull();
    });

    it.each(['', 'again'])('is not meant when a manager of secrets makes the token %s', async (again) => {
      const key = newKey();
      let created = await call(again ? clerk : manager, 'post', '', { name: 'a' }).expect(201);
      const { agentId } = jsonBody<{ agentId: string }>(created);
      if (again) created = await call(manager, 'post', `/${agentId}/regenerate-registration-token`).expect(200);
      expect((await register(created, key).expect(201)).body).toHaveProperty('keyFingerprint');
      expect(await keyOf(agentId)).toBe(key.publicKey);
    });

    it('cannot remove a key, which would make a stolen session enough for connections', async () => {
      const created = await call(manager, 'post', '', { name: 'a' }).expect(201);
      const { agentId } = jsonBody<{ agentId: string }>(created);
      await register(created, newKey()).expect(201);
      await call(clerk, 'delete', `/${agentId}/key`).expect(403);
      expect(await keyOf(agentId)).not.toBeNull();
    });

    it('is who staff are while they act as a role without secrets, whatever they may do themselves', async () => {
      const jwt = app.get(JwtService, { strict: false });
      const O = org.org.organizationId;
      const staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE, PermissionENUM.SUPER_ADMIN_SUPER_ADMIN]);
      await ds.query(`INSERT INTO "role_memberships" ("userId", "roleId", "isActive") SELECT $1, "roleId", true FROM "roles" WHERE "roleENUM" = 'PLATFORM_ADMIN'`, [staff.user.userId]);
      const asStaff = (path: string, body: object) =>
        request(httpServer(app)).post(path).set('Authorization', `Bearer ${staff.accessToken}`).set('X-Impersonation-Elevate', '1').set('X-Impersonation-Reason', Buffer.from('support case SUP-1').toString('base64')).send(body);
      const ofAdmins = `FROM "roles" r, "permissions" p WHERE r."roleENUM" = 'ADMIN' AND p."permissionENUM" = 'SECRET_MANAGE'`;
      const taken = await ds.query<[unknown[], number]>(
        `DELETE FROM "role_permissions" rp USING "roles" r, "permissions" p WHERE rp."roleId" = r."roleId" AND rp."permissionId" = p."permissionId" AND r."roleENUM" = 'ADMIN' AND p."permissionENUM" = 'SECRET_MANAGE'`,
      );
      try {
        expect(taken[1]).toBe(1);
        await asStaff('/platform/impersonate', { targetUserId: clerk.user.userId, targetOrgId: O, reason: 'support case (SUP-1)' }).expect((res) => expect([200, 201]).toContain(res.status));
        const created = await asStaff(`/organizations/${O}/agents`, { name: 'a' }).expect(201);
        await register(created, newKey()).expect(201);
        expect(await keyOf(jsonBody<{ agentId: string }>(created).agentId)).toBeNull();
        await asStaff('/platform/impersonate/end', {});
      } finally {
        await ds.query(`INSERT INTO "role_permissions" ("roleId", "permissionId") SELECT r."roleId", p."permissionId" ${ofAdmins} ON CONFLICT DO NOTHING`);
        await ds.query(`DELETE FROM "role_memberships" WHERE "userId" = $1`, [staff.user.userId]);
        await deleteBootstrappedUser(ds, staff);
      }
    });

    it('cannot turn the delivery on, and neither can somebody who manages only secrets', async () => {
      const jwt = app.get(JwtService, { strict: false });
      const secretsOnly = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.SECRET_MANAGE, PermissionENUM.AGENT_READ]);
      await call(clerk, 'put', '/secret-delivery', { enabled: true }).expect(403);
      await call(secretsOnly, 'put', '/secret-delivery', { enabled: true }).expect(403);
      await call(manager, 'put', '/secret-delivery', { enabled: true }).expect(200);
      await deleteBootstrappedUser(ds, secretsOnly);
    });
  });

  it('registers one agent with one token, also when two ask at once (svc-004-07)', async () => {
    await ds.getRepository(Agent).update({ agentId: otherAgent.agentId, organizationId: other.org.organizationId }, { status: AgentStatusENUM.REVOKED });
    const { agentId, registrationToken } = jsonBody<{ agentId: string; registrationToken: string }>(await api('/agents', otherAdmin).post({ name: 'second' }).expect(201));
    const answers = await Promise.all([1, 2, 3].map(() => request(httpServer(app)).post('/agent/register').send({ agentId, registrationToken })));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 401, 401]);
    await request(httpServer(app)).post('/agent/register').set(AGENT_PUBLIC_KEY_HEADER, 'short').send({ agentId, registrationToken }).expect(400);
  });

  it('allows a secret on agents only when a person has made it', async () => {
    const created = await api('/secret-refs').post({ name: 'plain', kind: SecretKindENUM.GENERIC, value: VALUE }).expect(201);
    expect(created.body).toMatchObject({ allowedOnAgents: false });
    const id = jsonBody<{ secretRefId: string }>(created).secretRefId;
    await api(`/secret-refs/${id}/allowed-on-agents`, otherAdmin).put({ allowedOnAgents: true }).expect(404);
    expect((await api(`/secret-refs/${id}/allowed-on-agents`).put({ allowedOnAgents: true }).expect(200)).body).toMatchObject({ allowedOnAgents: true });
    await ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: orgId() }, { madeFor: SecretMadeForENUM.BILLING, allowedOnAgents: false });
    expect((await api(`/secret-refs/${id}/allowed-on-agents`).put({ allowedOnAgents: true })).body).toMatchObject({ code: 'SECRET_RESERVED' });
  });

  it('raises the alarm at the tenth refusal within a minute', async () => {
    const flowRunId = await claimed();
    const redis = new Redis(process.env.REDIS_URL!);
    await redis.del(`kf:agent-secrets-refused:${agent.agentId}`);
    await redis.quit();
    emitted.length = 0;
    for (let i = 0; i < 12; i++) await ask(flowRunId, { ...proofFor(flowRunId), attempt: 9 }).expect(409);
    expect(emitted.filter(([name]) => name === 'agent.secrets_refused')).toEqual([['agent.secrets_refused', { agentId: agent.agentId, organizationId: orgId(), count: 10, code: 'BAD_SIGNATURE' }]]);
  });

  it('has the value in no log, event, run or Redis', async () => {
    const flowRunId = await claimed();
    const written: unknown[] = [];
    const catching = (...args: unknown[]) => void written.push(args);
    app.useLogger({ log: catching, error: catching, warn: catching, debug: catching, verbose: catching, fatal: catching });
    await ask(flowRunId).expect(200);
    await ask(flowRunId, { ...proofFor(flowRunId), attempt: 3 }).expect(409);
    app.useLogger(false);
    const redis = new Redis(process.env.REDIS_URL!);
    const inRedis: unknown[] = [];
    for (const key of await redis.keys('*')) {
      const type = await redis.type(key);
      if (type === 'string') inRedis.push(await redis.get(key));
      else if (type === 'hash') inRedis.push(await redis.hgetall(key));
      else if (type === 'stream') inRedis.push(await redis.xrange(key, '-', '+'));
      else if (type === 'list') inRedis.push(await redis.lrange(key, 0, -1));
    }
    await redis.quit();
    // The checks below would say nothing if nothing had been caught.
    expect(JSON.stringify(written)).toContain('secrets refused');
    expect(emitted.length).toBeGreaterThan(0);
    expect(inRedis.length).toBeGreaterThan(0);
    expect(JSON.stringify([written, emitted, await runRow(flowRunId), await logsOf(flowRunId), inRedis])).not.toMatch(/marker-/);
  });

  // Last: it cannot be undone without the token.
  it('refuses every delivery after the vault was locked, while a run in progress keeps its connections (D14)', async () => {
    const flowRunId = await claimed();
    const running = await claimed(graphWith(secretRefId, { connection: connectorInstanceId }));
    const queued = await newRun(graphWith(secretRefId, { connection: connectorInstanceId }));
    const credentialsFor = (id: string) =>
      request(httpServer(app))
        .post(`/agent/runs/${id}/resolve-credentials`)
        .set('Authorization', `Bearer ${agent.sessionToken}`)
        .set(AGENT_PROOF_HEADER, Buffer.from(JSON.stringify(proofFor(id, { connectorInstanceId }))).toString('base64url'))
        .send({ connectorInstanceId });
    await app.get(VaultLockService, { strict: false }).lock(orgId());
    await expectRefused(await ask(flowRunId), 409, 'VAULT_LOCKED', flowRunId);
    expect(await runRow(flowRunId)).toMatchObject({ status: RunStatusENUM.FAILED, error: { message: 'The vault is locked. An administrator must unlock it before this flow can run.' } });
    const kept = await credentialsFor(running).expect(200);
    expect(JSON.parse(opened(kept).plaintext)).toMatchObject({ creds: { token: CONNECTION_VALUE } });
    expect(await runRow(running)).toMatchObject({ status: RunStatusENUM.RUNNING });

    // Queued at the lock: no claim takes it, and if it ran all the same, it would get no connection.
    await claim(queued).expect(410);
    await ds.getRepository(FlowRun).update({ flowRunId: queued }, { status: RunStatusENUM.RUNNING });
    await expectRefused(await credentialsFor(queued), 409, 'VAULT_LOCKED', queued);
    expect(await runRow(queued)).toMatchObject({ status: RunStatusENUM.FAILED });
  });
});
