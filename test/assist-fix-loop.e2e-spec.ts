/**
 * E2E: propose_flow_fix confirm→apply + decline — real Postgres (svc_test).
 *
 * Exercises the full HTTP → controller → AssistService → FlowService path so:
 *   1. ValidationPipe wires correctly (Anthropic-style `toolu_…` callIds pass).
 *   2. On CONFIRM: `propose_flow_fix` handler is invoked, `applySetField` mutates
 *      `workingFlowData`, and `persistWorkingFlow` commits the draft to Postgres.
 *      The final graph must reflect the new field value.
 *   3. On DECLINE: the handler is NOT invoked; the draft is unchanged.
 *
 * Anthropic is replaced by FakeAnthropic (deterministic script queue) so
 * no real LLM calls are made. VaultClient and AssistConfigService are mocked.
 *
 * Component used: `http_request` + `url` field (STRING type) — matches the
 * unit tests for apply-set-field and propose-flow-fix which use the same
 * combination, ensuring `ComponentService.listManifests()` resolves the
 * manifest without needing a dedicated seed record.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistMessageRoleENUM, Flow, FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistTurnLock, type TurnLease } from '../src/assist/services/assist-turn-lock.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { FakeAnthropic, toolUse, textDelta, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const VERTEX_ID = 'v-fix-test';
const FIELD_NAME = 'url';
const INITIAL_URL = 'https://old.example.com';
const NEW_URL = 'https://new.example.com';

/**
 * A one-node flow graph using `kineticflux.http_request` (the real componentId
 * format: `${vendor}.${componentName}`). This is the same component the unit
 * tests for applySetField use (just with the correct fully-qualified id that
 * ALL_MANIFESTS and FlowGraphValidator require). The `url` field is a STRING
 * input in the http_request manifest, so it passes validateStructure.
 */
const HTTP_REQUEST_FLOW_GRAPH: FlowGraph = {
  nodes: [
    {
      id: VERTEX_ID,
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: 'kineticflux.http_request', [FIELD_NAME]: INITIAL_URL },
    },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Seed org + flow + FLOW_EDIT actor in one shot. */
async function seedScenario(
  ds: DataSource,
  jwt: JwtService,
): Promise<{
  orgId: string;
  flowId: string;
  token: string;
  fixture: SeededFixture;
  actor: BootstrappedUser;
}> {
  const fixture = await seedOrgAndFlow(ds, { flowGraph: HTTP_REQUEST_FLOW_GRAPH });
  const actor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
  return {
    orgId: fixture.org.organizationId,
    flowId: fixture.flow.flowId,
    token: actor.accessToken,
    fixture,
    actor,
  };
}

/** Read the draft FlowVersion graph directly from the writer DB (no replica lag). */
async function readDraftGraph(ds: DataSource, flowId: string, orgId: string): Promise<FlowGraph> {
  const flow = await ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId: orgId } });
  const draftId = flow.draftVersionId;
  if (!draftId) throw new Error(`Flow ${flowId} has no draftVersionId`);
  const version = await ds.getRepository(FlowVersion).findOneOrFail({ where: { flowVersionId: draftId, organizationId: orgId } });
  return version.data;
}

/** Extract a field value from the named vertex in a FlowGraph. */
function readVertexField(graph: FlowGraph, vertexId: string, fieldName: string): unknown {
  const node = graph.nodes.find((n) => n.id === vertexId);
  if (!node) throw new Error(`vertex ${vertexId} not found in graph`);
  return (node.data as Record<string, unknown>)[fieldName];
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('Assist fix-loop — propose_flow_fix confirm→apply + decline (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let anthropic: FakeAnthropic;
  let assistService: AssistService;

  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: 'ANTHROPIC',
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-test',
          baseUrl: null,
        }),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    assistService = module.get(AssistService);
    anthropic = new FakeAnthropic();
    assistService.setProviderForTest(new AnthropicProvider(anthropic as never));
  }, 60_000);

  afterAll(async () => {
    for (const orgId of seededOrgs) {
      try {
        await ds.getRepository(AssistMessage).delete({ organizationId: orgId });
        await ds.getRepository(AssistConversation).delete({ organizationId: orgId });
        await deleteSeededOrg(ds, orgId);
      } catch {
        // best-effort
      }
    }
    for (const u of seededUsers) {
      try {
        await deleteBootstrappedUser(ds, u);
      } catch {
        // best-effort
      }
    }
    await app.close();
  });

  beforeEach(() => {
    anthropic.reset();
  });

  // ─── Confirm path ───────────────────────────────────────────────────────────

  describe('confirm → apply → persist', () => {
    it('(confirmed) propose_flow_fix tool_use callId passes ValidationPipe; on confirm the vertex field is persisted to the draft', async () => {
      const { orgId, flowId, token, fixture, actor } = await seedScenario(ds, jwt);
      seededOrgs.push(orgId);
      // Track the bootstrapped user so afterAll can call deleteBootstrappedUser,
      // matching the teardown pattern used by the other assist e2e suites.
      seededUsers.push(actor);

      // Pre-condition: draft graph has the INITIAL_URL.
      const graphBefore = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphBefore, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      // Anthropic-style tool_use id (NOT a UUID — regression guard for IsUUID validation).
      const toolUseId = 'toolu_fixloop_confirm_01';

      // Turn 1: LLM emits propose_flow_fix → consequence:'confirm' → suspend.
      anthropic.enqueue([
        toolUse(toolUseId, 'propose_flow_fix', {
          rationale: 'set the missing url',
          changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }],
        }),
        stop(100, 5),
      ]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'fix the url' });

      expect(turn1.status).toBe(201);

      // Assert: SSE carried a confirmation-required block.
      const confBlock = turn1.text
        .split('\n\n')
        .map((blk: string) => blk.trim())
        .find((blk: string) => blk.startsWith('event: confirmation-required'));
      expect(confBlock).toBeDefined();

      const confDataLine = confBlock!.split('\n').find((l: string) => l.startsWith('data: '))!;
      const confData = JSON.parse(confDataLine.slice('data: '.length)) as { callId: string };
      expect(confData.callId).toBe(toolUseId);

      // Assert: draft graph is NOT yet changed (tool didn't run).
      const graphAfterTurn1 = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterTurn1, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      // Turn 2: confirm. LLM queued for the follow-up acknowledgement.
      anthropic.enqueue([textDelta('Done! The url has been updated.'), stop(50, 10)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: toolUseId, values: { __confirmation: true, confirmed: true } },
        });

      // Must NOT be 400 (regression guard — old IsUUID would reject 'toolu_…' ids).
      expect(turn2.status).not.toBe(400);
      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // Primary assertion: draft graph now has the NEW_URL.
      const graphAfterConfirm = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterConfirm, VERTEX_ID, FIELD_NAME)).toBe(NEW_URL);

      // Unused fixture variable guard — fixture is used by the teardown path
      // (seededOrgs tracks orgId from fixture).
      void fixture;
    });
  });

  it('of two answers that arrive together, one is taken (svc-012-01, svc-013-01)', async () => {
    const { orgId, flowId, token, actor } = await seedScenario(ds, jwt);
    seededOrgs.push(orgId);
    seededUsers.push(actor);
    const send = (body: object) => request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send(body);
    const callId = 'toolu_fixloop_twice_01';
    anthropic.enqueue([toolUse(callId, 'propose_flow_fix', { rationale: 'r', changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }] }), stop(100, 5)]);
    await send({ text: 'fix the url' });
    anthropic.enqueue([textDelta('Done.'), stop(50, 10)]);
    anthropic.enqueue([textDelta('Done.'), stop(50, 10)]);

    const answer = () => send({ formSubmission: { callId, values: { __confirmation: true, confirmed: true } } });
    const answers = await Promise.all([answer(), answer(), answer()]);

    expect(answers.filter((a) => a.text.includes('event: done'))).toHaveLength(1);
    expect(answers.filter((a) => a.text.includes('"code":"already_answered"'))).toHaveLength(2);
    expect(await ds.getRepository(AssistMessage).count({ where: { organizationId: orgId, role: AssistMessageRoleENUM.TOOL } })).toBe(1);
  });

  // The conversation row is held here, so all answers are under way before one can be
  // stored: without the lock in persistAnswer each has then found no other answer.
  it('of answers that overlap for certain, one is taken (svc-924-03)', async () => {
    const { orgId, flowId, token, actor } = await seedScenario(ds, jwt);
    seededOrgs.push(orgId);
    seededUsers.push(actor);
    const send = (body: object) => request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send(body);
    const callId = 'toolu_fixloop_overlap_01';
    anthropic.enqueue([toolUse(callId, 'propose_flow_fix', { rationale: 'r', changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }] }), stop(100, 5)]);
    await send({ text: 'fix the url' });
    for (let i = 0; i < 3; i++) anthropic.enqueue([textDelta('Done.'), stop(50, 10)]);

    // One turn runs at a time (svc-926-05), so answers no longer overlap here. The lock of the row still has to hold without that.
    const lease: TurnLease = { guard: () => Promise.resolve(), isLost: () => false, end: () => Promise.resolve() };
    const oneAtATime = jest.spyOn(app.get(AssistTurnLock), 'run').mockImplementation((_org, _subject, _left, _onLost, turn) => turn(lease));
    const holder = ds.createQueryRunner();
    let answers: request.Response[];
    try {
      await holder.startTransaction();
      const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')) as Array<{ pid: number }>;
      await holder.query('SELECT id FROM assist_conversations WHERE "organizationId" = $1 FOR UPDATE', [orgId]);
      const sent = Promise.all([1, 2, 3].map(() => send({ formSubmission: { callId, values: { __confirmation: true, confirmed: true } } }).then((r) => r)));
      const waiting = async () =>
        (await ds.query<Array<{ n: number }>>(`WITH RECURSIVE w AS (SELECT $1::int AS pid UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid))) SELECT count(*)::int - 1 AS n FROM w`, [pid]))[0].n;
      const until = Date.now() + 15_000;
      while ((await waiting()) < 3) {
        if (Date.now() > until) throw new Error('the three answers never waited for the conversation row');
        await new Promise((r) => setTimeout(r, 25));
      }
      await holder.commitTransaction();
      answers = await sent;
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
      oneAtATime.mockRestore();
    }

    expect(answers.filter((a) => a.text.includes('"code":"already_answered"'))).toHaveLength(2);
    expect(await ds.getRepository(AssistMessage).count({ where: { organizationId: orgId, role: AssistMessageRoleENUM.TOOL } })).toBe(1);
  }, 60_000);

  // ─── Decline path ──────────────────────────────────────────────────────────

  describe('decline → no-op', () => {
    it('(declined) when user declines the confirmation, the draft field is unchanged', async () => {
      const { orgId, flowId, token, actor } = await seedScenario(ds, jwt);
      seededOrgs.push(orgId);
      seededUsers.push(actor);

      // Pre-condition: draft graph has the INITIAL_URL.
      const graphBefore = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphBefore, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      const toolUseId = 'toolu_fixloop_decline_01';

      // Turn 1: LLM emits propose_flow_fix → suspend.
      anthropic.enqueue([
        toolUse(toolUseId, 'propose_flow_fix', {
          rationale: 'set the missing url',
          changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }],
        }),
        stop(100, 5),
      ]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'fix the url please' });

      expect(turn1.status).toBe(201);
      expect(turn1.text).toContain('event: confirmation-required');

      // Turn 2: decline.
      anthropic.enqueue([textDelta('Understood, I cancelled the fix.'), stop(30, 5)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: toolUseId, values: { __confirmation: true, confirmed: false } },
        });

      expect(turn2.status).not.toBe(400);
      expect(turn2.status).toBe(201);

      // Primary assertion: draft graph is still INITIAL_URL (handler never ran).
      const graphAfterDecline = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterDecline, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);
    });
  });
});
