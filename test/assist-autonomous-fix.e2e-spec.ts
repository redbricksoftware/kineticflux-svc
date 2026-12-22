/**
 * E2E: Assist autonomous-fix loop — auto-apply, gating, cap, undo (B1).
 *
 * Real Postgres (svc_test) + real NestJS pipeline. No real LLM or network calls.
 *
 * Cases:
 *   1. Auto-apply under consent:
 *      Turn 1  — model emits begin_autonomous_fix → turn SUSPENDS with
 *                 confirmation-required, draft NOT changed.
 *      Turn 2  — user confirms → pre-step re-invokes begin_autonomous_fix
 *                 (started:true on current blocks → consent active); the model
 *                 then emits propose_flow_fix{set_field} which auto-applies with
 *                 NO confirmation-required card → draft IS changed.
 *
 *   2. No consent → still gated:
 *      Fresh conversation, no begin_autonomous_fix in history. Model emits
 *      propose_flow_fix{set_field} → MUST see confirmation-required block and
 *      draft must NOT be changed.
 *
 *   3. Cap stop:
 *      Org cap set to autonomyMaxSelfDrivenRuns=1. Under active consent, the
 *      second run_flow{mode:test} in the same turn-chain → tool-result carries
 *      { error: { code: 'autonomy_cap_reached' } }.
 *
 *   4. Undo anchors to pre-loop:
 *      After an auto-apply turn, GET /assist/undo returns available:true with
 *      preGraph equal to the pre-loop graph; POST /assist/undo reverts the draft.
 *
 * Harness mirrors assist-fix-loop.e2e-spec.ts exactly:
 *   - AppModule with VaultClient + AssistConfigService overrides.
 *   - FakeAnthropic injected via assistService.setAnthropicClientForTest.
 *   - seedOrgAndFlow + bootstrapTestUser helpers.
 *   - Direct-INSERT pattern for FlowRun rows (avoids BullMQ race).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistOrgConfig, Flow, FlowRun, FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { FakeAnthropic, toolUse, textDelta, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

// ─── Constants ─────────────────────────────────────────────────────────────

const VERTEX_ID = '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10';
const FIELD_NAME = 'url';
const INITIAL_URL = 'https://old.example.com';
const NEW_URL = 'https://new.example.com';

/**
 * A one-node flow graph using `kineticflux.http_request` (the same component the
 * fix-loop e2e and propose-flow-fix unit tests use). The `url` field is a STRING
 * input in the http_request manifest so it passes validateStructure.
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

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Seed org + flow + FLOW_EDIT + FLOW_EXECUTE + FLOW_READ actor in one shot. */
async function seedScenario(
  ds: DataSource,
  jwt: JwtService,
  seededOrgs: string[],
  seededUsers: BootstrappedUser[],
): Promise<{
  orgId: string;
  flowId: string;
  token: string;
  fixture: SeededFixture;
  actor: BootstrappedUser;
}> {
  const fixture = await seedOrgAndFlow(ds, { flowGraph: HTTP_REQUEST_FLOW_GRAPH });
  const orgId = fixture.org.organizationId;
  seededOrgs.push(orgId);
  const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);
  seededUsers.push(actor);
  return { orgId, flowId: fixture.flow.flowId, token: actor.accessToken, fixture, actor };
}

/** Read the draft FlowVersion graph directly from the writer DB. */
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

/**
 * Parse the first `confirmation-required` SSE block from a raw SSE response body.
 * Returns null if no such block is found.
 */
function extractConfirmationRequired(sseText: string): { callId: string; toolName: string } | null {
  const blocks = sseText.split('\n\n');
  for (const blk of blocks) {
    const trimmed = blk.trim();
    if (!trimmed.startsWith('event: confirmation-required')) continue;
    const dataLine = trimmed.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    const payload = JSON.parse(dataLine.slice('data: '.length)) as { callId: string; toolName: string };
    return payload;
  }
  return null;
}

/**
 * Parse a tool-result SSE block from the body for a given callId.
 * Returns the `result` field or null.
 */
function extractToolResult(sseText: string, targetCallId?: string): Record<string, unknown> | null {
  const lines = sseText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== 'event: tool-result') continue;
    for (let j = i + 1; j < lines.length; j++) {
      const dl = lines[j].trim();
      if (!dl.startsWith('data: ')) {
        if (dl) break;
        continue;
      }
      const payload = JSON.parse(dl.slice('data: '.length)) as { callId: string; result: Record<string, unknown> };
      if (targetCallId == null || payload.callId === targetCallId) return payload.result;
      break;
    }
  }
  return null;
}

interface UndoAvailabilityBody {
  available: boolean;
  messageId?: string;
  preGraph?: unknown;
  currentGraph?: unknown;
}

interface UndoResultBody {
  revertedGraph: unknown;
}

// ─── Suite ──────────────────────────────────────────────────────────────────

describe('Assist autonomous-fix loop (e2e)', () => {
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
        await ds.getRepository(AssistOrgConfig).delete({ organizationId: orgId });
        await ds.getRepository(FlowRun).delete({ organizationId: orgId });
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

  // ─── Case 1: Auto-apply under consent ─────────────────────────────────────

  describe('Case 1: auto-apply under begin_autonomous_fix consent', () => {
    it('Turn 1 suspends with confirmation-required; Turn 2 (confirmed) auto-applies the fix — no confirmation-required for the fix, draft IS changed', async () => {
      const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);

      // Pre-condition: draft has the INITIAL_URL.
      const graphBefore = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphBefore, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      const consentCallId = 'toolu_begin_auto_fix_01';

      // Turn 1: model emits begin_autonomous_fix (a consequence:'confirm' tool) →
      // turn must SUSPEND with confirmation-required and NOT run the tool.
      anthropic.enqueue([toolUse(consentCallId, 'begin_autonomous_fix', { goal: 'fix the url field' }), stop(100, 5)]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'fix the flow autonomously' });

      expect(turn1.status).toBe(201);

      // Assert: SSE carried a confirmation-required for begin_autonomous_fix.
      const confBlock1 = extractConfirmationRequired(turn1.text);
      expect(confBlock1).not.toBeNull();
      expect(confBlock1!.callId).toBe(consentCallId);

      // Assert: draft is still INITIAL_URL — the tool didn't run.
      const graphAfterTurn1 = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterTurn1, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      // Turn 2: user confirms begin_autonomous_fix.
      // The pre-step re-invokes begin_autonomous_fix → { started: true } onto the
      // current turn's blocks → isAutonomousFixConsentActive returns true.
      // The model then emits propose_flow_fix{set_field} which must auto-apply
      // (no confirmation-required block, handler invoked directly).
      const fixCallId = 'toolu_propose_fix_auto_01';
      anthropic.enqueue([
        toolUse(fixCallId, 'propose_flow_fix', {
          rationale: 'set the correct url',
          changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }],
        }),
        stop(80, 8),
      ]);
      // Second stream: model acknowledges the applied fix with text.
      anthropic.enqueue([textDelta('Done — the url has been updated.'), stop(50, 6)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: consentCallId, values: { __confirmation: true, confirmed: true } },
        });

      expect(turn2.status).not.toBe(400);
      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // Primary assertion: NO confirmation-required for the propose_flow_fix call.
      const confBlock2 = extractConfirmationRequired(turn2.text);
      expect(confBlock2).toBeNull();

      // Primary assertion: the draft graph now has NEW_URL.
      const graphAfterConfirm = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterConfirm, VERTEX_ID, FIELD_NAME)).toBe(NEW_URL);
    });
  });

  // ─── Case 2: No consent → still gated ─────────────────────────────────────

  describe('Case 2: propose_flow_fix with set_field but NO prior consent is still gated', () => {
    it('emits confirmation-required and does NOT apply the fix to the draft', async () => {
      const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);

      // Pre-condition: draft has the INITIAL_URL.
      const graphBefore = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphBefore, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      const fixCallId = 'toolu_propose_fix_no_consent_01';

      // Fresh conversation: no begin_autonomous_fix in history.
      // Model emits propose_flow_fix directly — should still gate with confirmation-required.
      anthropic.enqueue([
        toolUse(fixCallId, 'propose_flow_fix', {
          rationale: 'set the correct url',
          changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }],
        }),
        stop(100, 5),
      ]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'fix the url for me' });

      expect(turn1.status).toBe(201);

      // Primary assertion: confirmation-required MUST be emitted (no auto-apply without consent).
      const confBlock = extractConfirmationRequired(turn1.text);
      expect(confBlock).not.toBeNull();
      expect(confBlock!.callId).toBe(fixCallId);

      // Primary assertion: draft is still INITIAL_URL — handler not invoked.
      const graphAfterTurn1 = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterTurn1, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);
    });
  });

  // ─── Case 3: Cap stop ─────────────────────────────────────────────────────

  describe('Case 3: autonomy cap blocks the second test run when maxSelfDrivenRuns=1', () => {
    /**
     * Choreography for a two-run loop within one turn-chain:
     *
     * Turn 1 (fresh text):  model emits begin_autonomous_fix → suspend, confirmation-required.
     * Turn 2 (confirmed):   pre-step runs begin_autonomous_fix (→ started:true on blocks).
     *   Stream A:  run_flow{mode:'test'} → run #1 (count=1; cap=1 → count ≤ cap → allowed).
     *   Stream B:  run_flow{mode:'test'} → run #2 (count=2; 2 > 1 → blocked with autonomy_cap_reached).
     *   Stream C:  final text ("summarizing...").
     *
     * To keep the FakeAnthropic wiring simple we enqueue three separate scripts for
     * the three Anthropic stream calls the dispatch loop makes in Turn 2.
     *
     * The autonomy cap is enforced via the org's `autonomyMaxSelfDrivenRuns` column in
     * `assist_org_configs` — seeded as a direct DB INSERT before the turn runs.
     *
     * The `run_flow` tool requires a live flow with a published version (which seedOrgAndFlow
     * provides). The handler inserts a real FlowRun row (QUEUED status); we track these
     * for teardown.
     */
    it('second run_flow in the same consent window returns autonomy_cap_reached when cap=1', async () => {
      const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);

      // Seed a cap of 1 for this org (overrides the platform default of 3).
      // AssistOrgConfig requires `provider` (enum NOT NULL) and `modelId` (text NOT NULL).
      // Use an UPSERT raw query so we can set all required columns without importing
      // every enum. `loadAutonomyOverrides` only reads autonomyMaxSelfDrivenRuns.
      await ds.query(
        `INSERT INTO assist_org_configs ("organizationId", provider, "modelId", "autonomyMaxSelfDrivenRuns")
         VALUES ($1, 'ANTHROPIC', 'claude-opus-5-6', 1)
         ON CONFLICT ("organizationId") DO UPDATE SET "autonomyMaxSelfDrivenRuns" = 1`,
        [orgId],
      );

      const consentCallId = 'toolu_begin_auto_fix_cap_01';

      // Turn 1: model emits begin_autonomous_fix → suspend.
      anthropic.enqueue([toolUse(consentCallId, 'begin_autonomous_fix', { goal: 'fix by running tests' }), stop(100, 5)]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'autonomously fix by running test runs' });

      expect(turn1.status).toBe(201);
      const confBlock = extractConfirmationRequired(turn1.text);
      expect(confBlock).not.toBeNull();
      expect(confBlock!.callId).toBe(consentCallId);

      // Turn 2 (confirmed): pre-step runs begin_autonomous_fix → started:true on blocks.
      // Stream A — run #1 (count will be 1; ≤ cap → allowed).
      const run1CallId = 'toolu_run_flow_1';
      // Stream B — run #2 (count will be 2; > cap=1 → blocked).
      const run2CallId = 'toolu_run_flow_2';

      anthropic.enqueue([toolUse(run1CallId, 'run_flow', { mode: 'test' }), stop(60, 5)]);
      anthropic.enqueue([toolUse(run2CallId, 'run_flow', { mode: 'test' }), stop(60, 5)]);
      anthropic.enqueue([textDelta('Autonomy cap reached — summarizing.'), stop(40, 4)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: consentCallId, values: { __confirmation: true, confirmed: true } },
        });

      expect(turn2.status).not.toBe(400);
      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // Primary assertion: the second run_flow tool-result must carry autonomy_cap_reached.
      const capResult = extractToolResult(turn2.text, run2CallId);
      expect(capResult).not.toBeNull();
      expect(capResult!.error).toBeDefined();
      const errPayload = capResult!.error as { code: string };
      expect(errPayload.code).toBe('autonomy_cap_reached');

      // Belt-and-suspenders: the first run was NOT blocked.
      const run1Result = extractToolResult(turn2.text, run1CallId);
      // run_flow returns { flowRunId, status } on success — no error key.
      if (run1Result !== null) {
        expect(run1Result.error).toBeUndefined();
      }
    });
  });

  it('a test run in the same turn runs the flow as the turn has edited it (svc-013-02, svc-016-01)', async () => {
    const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);
    const set = (id: string, value: string) => toolUse(id, 'set_field_value', { vertexId: VERTEX_ID, fieldName: FIELD_NAME, value });
    anthropic.enqueue([set('toolu_set_1', NEW_URL), stop()], [toolUse('toolu_run_1', 'run_flow', { mode: 'test' }), stop()], [toolUse('toolu_run_2', 'run_flow', { mode: 'test' }), stop()]);
    anthropic.enqueue([textDelta('Tested.'), stop()]);

    const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'set the url and test it twice' });

    expect(turn.text).toContain('event: done');
    const runs = await ds.getRepository(FlowRun).find({ where: { organizationId: orgId }, select: { flowRunId: true, flowVersionId: true, flowSnapshot: true } });
    expect(runs.map((r) => readVertexField(r.flowSnapshot, VERTEX_ID, FIELD_NAME))).toEqual([NEW_URL, NEW_URL]);
    expect(runs[0].flowVersionId).toBe(runs[1].flowVersionId); // the second run found nothing new to save
  });

  it('the user reads and confirms a value that only looks random, and it is what the flow gets (svc-016-02)', async () => {
    const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);
    const sheet = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
    const send = (body: object) => request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send(body);
    anthropic.enqueue([toolUse('toolu_gen', 'add_node', { componentId: 'google.gsheets_get_values', position: { x: 300, y: 0 }, initialConfig: { range: 'A1:B2' } }), stop()], [textDelta('Added.'), stop()]);
    const added = await send({ text: 'read a spreadsheet' });
    const vertexId = (extractToolResult(added.text, 'toolu_gen') as { vertexId: string }).vertexId;

    anthropic.enqueue([toolUse('toolu_fix', 'propose_flow_fix', { rationale: 'the sheet you named', changes: [{ kind: 'set_field', vertexId, fieldName: 'spreadsheetId', value: sheet }] }), stop()]);
    const asked = await send({ text: `use ${sheet}` });
    expect(extractConfirmationRequired(asked.text)).toMatchObject({ summary: { detail: expect.stringContaining(`to "${sheet}"`) as string } });

    anthropic.enqueue([textDelta('Done.'), stop()]);
    await send({ formSubmission: { callId: 'toolu_fix', values: { __confirmation: true, confirmed: true } } });
    expect(readVertexField(await readDraftGraph(ds, flowId, orgId), vertexId, 'spreadsheetId')).toBe(sheet);
  });

  it('a confirmed production run gets the ordinary id that the user saw (svc-016-02)', async () => {
    const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);
    await ds.getRepository(Flow).update({ flowId, organizationId: orgId }, { publishedVersionId: (await ds.getRepository(Flow).findOneByOrFail({ flowId, organizationId: orgId })).draftVersionId });
    const send = (body: object) => request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send(body);
    const inputs = { order: 'd90cdd1676708bfe57ef84fc55dcf962' };
    anthropic.enqueue([toolUse('toolu_prod', 'run_flow', { mode: 'prod', inputs }), stop()]);
    const asked = await send({ text: 'run it for this order' });
    expect(extractConfirmationRequired(asked.text)).toMatchObject({ summary: { detail: expect.stringContaining(inputs.order) as string } });

    anthropic.enqueue([textDelta('Started.'), stop()]);
    const confirmed = await send({ formSubmission: { callId: 'toolu_prod', values: { __confirmation: true, confirmed: true } } });
    expect(extractToolResult(confirmed.text, 'toolu_prod')).toMatchObject({ status: 'QUEUED' });
    const [run] = await ds.getRepository(FlowRun).find({ where: { organizationId: orgId } });
    expect(JSON.stringify(run)).toContain(inputs.order);
  });

  // ─── Case 4: Undo anchors to pre-loop graph ────────────────────────────────

  describe('Case 4: undo anchors to the pre-loop graph after an auto-apply turn', () => {
    it('GET /assist/undo returns available:true with preGraph=pre-loop; POST /assist/undo reverts', async () => {
      const { orgId, flowId, token } = await seedScenario(ds, jwt, seededOrgs, seededUsers);

      // Record the pre-loop graph (INITIAL_URL).
      const preLoopGraph = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(preLoopGraph, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      const consentCallId = 'toolu_begin_auto_fix_undo_01';

      // Turn 1: model emits begin_autonomous_fix → suspend.
      anthropic.enqueue([toolUse(consentCallId, 'begin_autonomous_fix', { goal: 'fix and check undo' }), stop(100, 5)]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'fix the flow and then I want to be able to undo' });

      expect(turn1.status).toBe(201);
      const confBlock = extractConfirmationRequired(turn1.text);
      expect(confBlock).not.toBeNull();

      // Turn 2 (confirmed): model emits propose_flow_fix{set_field} → auto-applies.
      const fixCallId = 'toolu_propose_fix_undo_01';
      anthropic.enqueue([
        toolUse(fixCallId, 'propose_flow_fix', {
          rationale: 'set the correct url',
          changes: [{ kind: 'set_field', vertexId: VERTEX_ID, fieldName: FIELD_NAME, value: NEW_URL }],
        }),
        stop(80, 8),
      ]);
      anthropic.enqueue([textDelta('Applied the fix.'), stop(50, 5)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: consentCallId, values: { __confirmation: true, confirmed: true } },
        });

      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // Verify the fix was applied (sanity check).
      const graphAfterFix = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterFix, VERTEX_ID, FIELD_NAME)).toBe(NEW_URL);

      // GET /assist/undo — must be available, preGraph must be the pre-loop graph.
      const getUndoRes = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

      expect(getUndoRes.status).toBe(200);
      const undoAvailBody = jsonBody<UndoAvailabilityBody>(getUndoRes);
      expect(undoAvailBody.available).toBe(true);
      expect(undoAvailBody.preGraph).toBeDefined();

      // The preGraph in the snapshot must have INITIAL_URL for the vertex field.
      const snapPreGraph = undoAvailBody.preGraph as FlowGraph;
      const snapNode = snapPreGraph.nodes.find((n) => n.id === VERTEX_ID);
      expect(snapNode).toBeDefined();
      expect((snapNode!.data as Record<string, unknown>)[FIELD_NAME]).toBe(INITIAL_URL);

      // POST /assist/undo — must revert the draft to INITIAL_URL.
      const postUndoRes = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

      expect(postUndoRes.status).toBe(201);
      const undoResultBody = jsonBody<UndoResultBody>(postUndoRes);
      expect(undoResultBody.revertedGraph).toBeDefined();

      // After undo, the draft must have INITIAL_URL.
      const graphAfterUndo = await readDraftGraph(ds, flowId, orgId);
      expect(readVertexField(graphAfterUndo, VERTEX_ID, FIELD_NAME)).toBe(INITIAL_URL);

      // After a successful undo, GET undo should return available:false.
      const getUndoAfterRes = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

      expect(getUndoAfterRes.status).toBe(200);
      const undoAfterBody = jsonBody<UndoAvailabilityBody>(getUndoAfterRes);
      expect(undoAfterBody.available).toBe(false);
    });
  });
});
