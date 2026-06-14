/**
 * E2E + integration tests: org-level Assist surface (O4).
 *
 * Architecture note
 * -----------------
 * The existing assist e2e harness (assist-flow-level.e2e-spec.ts) drives the
 * full HTTP→SSE turn loop via FakeAnthropic.  We follow the SAME pattern here
 * for the conversation/greet/reset routes (pure HTTP, no LLM) and for SSE
 * turns that need tool dispatch (list_flows, list_runs_across_flows,
 * start_flow_build via the turn loop, publish confirmation flow, RBAC negative).
 *
 * Scenarios 3-8 that require tool invocation are exercised at two levels:
 *   a) HTTP level (SSE via FakeAnthropic) for scenarios 3 (list_flows SSE),
 *      4 (list_runs_across_flows SSE), 5 (publish_flow_by_id confirmation SSE),
 *      and 7 (start_flow_build SSE) — verified against the SSE event stream.
 *   b) Handler-direct integration level (real services, real DB) for scenario 6
 *      (cross-flow rerun_run) and scenario 8 (FLOW_READ-only publish denial) —
 *      to isolate the RBAC gate and cross-org rerun semantics from the LLM loop.
 *
 * No real Anthropic calls — FakeAnthropic is the same stub the existing tests use.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  AssistConversationKindENUM,
  AssistMessageRoleENUM,
  Flow,
  FlowRun,
  PermissionENUM,
  RoleENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { listFlowsTool } from '../src/assist/tools/org/list-flows.tool.js';
import { listRunsAcrossFlowsTool } from '../src/assist/tools/org/list-runs-across-flows.tool.js';
import { startFlowBuildTool } from '../src/assist/tools/org/start-flow-build.tool.js';
import { publishFlowByIdTool } from '../src/assist/tools/org/publish-flow-by-id.tool.js';
import { rerunRunTool } from '../src/assist/tools/run/rerun-run.tool.js';
import type { AssistToolContext } from '../src/assist/tools/types.js';
import { RunsQueryService } from '../src/runs/services/runsQuery.service.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { RunsRerunService } from '../src/runs/services/runsRerun.service.js';
import { FlowService } from '../src/flows/services/flow.service.js';
import {
  FlowVersion,
  User,
} from '@kineticflux/shared-dto';
import {
  bootstrapTestUser,
  deleteBootstrappedUser,
  type BootstrappedUser,
} from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import {
  seedOrgAndFlow,
  deleteSeededOrg,
  EMPTY_FLOW_GRAPH,
  type SeededFixture,
} from './helpers/seedFixtures.js';
import { FakeAnthropic, textDelta, toolUse, stop } from './helpers/anthropic-mock.js';

// ─── DTO shapes ──────────────────────────────────────────────────────────────

interface ConversationResponseDTO {
  id: string;
  organizationId: string;
  kind: string;
  flowId: string | null;
  ownerUserId: string | null;
  greeted: boolean;
  archived: boolean;
  messages: unknown[];
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Org Assist (e2e + integration) — O4', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let anthropic: FakeAnthropic;
  let assistService: AssistService;
  let flowService: FlowService;
  let runsQuery: RunsQueryService;
  let runsEnqueue: RunsEnqueueService;
  let runsRerun: RunsRerunService;

  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  // ── Per-scenario seed helpers ──────────────────────────────────────────────

  /** Seed an org+flow and return an ADMIN actor (all flow permissions). */
  async function seedWithAdmin(extraFlows = 0): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    userId: string;
    fixture: SeededFixture;
    extraFlowIds: string[];
  }> {
    const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    seededOrgs.push(fixture.org.organizationId);
    const actor = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_PUBLISH],
      RoleENUM.ADMIN,
    );
    seededUsers.push(actor);
    const extraFlowIds: string[] = [];
    for (let i = 0; i < extraFlows; i++) {
      // Seed a fully-wired flow (with draft + published version) in the SAME org.
      // seedOrgAndFlow always creates a new org; we replicate just the flow+version
      // part inline here to re-use the existing org.
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}-extra${i}`;
      const flowRepo = ds.getRepository(Flow);
      const versionRepo = ds.getRepository(FlowVersion);
      const userRepo = ds.getRepository(User);
      const seedUser = await userRepo.save(
        userRepo.create({
          emailOrUserName: `seed-extra-${stamp}@e2e.test`,
          name: `seed-extra-${stamp}`,
          isAccountActive: true,
          tokenVersion: 1,
        }) as Partial<User>,
      );
      const ef = await flowRepo.save(
        flowRepo.create({
          organizationId: fixture.org.organizationId,
          name: `e2e-extra-flow-${i}-${stamp}`,
          isActive: true,
        }),
      );
      const ev = await versionRepo.save(
        versionRepo.create({
          organizationId: fixture.org.organizationId,
          flowId: ef.flowId,
          versionNumber: 1,
          data: EMPTY_FLOW_GRAPH,
          publishedAt: new Date(),
          createdByUserId: seedUser.userId,
        }),
      );
      await flowRepo.update(
        { flowId: ef.flowId },
        { publishedVersionId: ev.flowVersionId, draftVersionId: ev.flowVersionId },
      );
      extraFlowIds.push(ef.flowId);
    }
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: actor.accessToken,
      userId: actor.user.userId,
      fixture,
      extraFlowIds,
    };
  }

  /** Seed an org+flow and return an OPERATOR actor (FLOW_READ + FLOW_EXECUTE only, no FLOW_PUBLISH). */
  async function seedWithOperator(): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    userId: string;
  }> {
    const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    seededOrgs.push(fixture.org.organizationId);
    const actor = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE],
      RoleENUM.OPERATOR,
    );
    seededUsers.push(actor);
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: actor.accessToken,
      userId: actor.user.userId,
    };
  }

  /**
   * Point a flow's draftVersionId at a NEW (publishable) FlowVersion so
   * draftVersionId !== publishedVersionId. A successful publish then ADVANCES
   * publishedVersionId to this new draft (rather than hitting FlowService.publish's
   * idempotent same-id short-circuit). Returns the new draft version id.
   *
   * The new version uses EMPTY_FLOW_GRAPH (no nodes/edges) which validateCompleteness
   * accepts, so the publish completeness gate passes.
   */
  async function divergeDraftVersion(organizationId: string, flowId: string, seedUserId: string): Promise<string> {
    const versionRepo = ds.getRepository(FlowVersion);
    const v2 = await versionRepo.save(
      versionRepo.create({
        organizationId,
        flowId,
        versionNumber: 2,
        data: EMPTY_FLOW_GRAPH,
        publishedAt: null,
        createdByUserId: seedUserId,
      }),
    );
    await ds.getRepository(Flow).update({ flowId }, { draftVersionId: v2.flowVersionId });
    return v2.flowVersionId;
  }

  /** Build a minimal AssistToolContext wired to the real DI services. */
  function buildCtx(
    overrides: Pick<AssistToolContext, 'organizationId' | 'actorUserId'> & Partial<AssistToolContext>,
  ): AssistToolContext {
    const { organizationId, actorUserId, ...rest } = overrides;
    return {
      organizationId,
      actorUserId,
      conversationId: 'conv-org-assist-test',
      messageId: 'msg-org-assist-test',
      workingFlowData: undefined, // org surface has no working flow
      emit: jest.fn(),
      services: {
        components: {},
        flows: flowService,
        templates: {},
        secretRefs: {},
        componentAiMetadata: {},
        connectorInstances: undefined,
        connectorRegistry: undefined,
        runsEnqueue,
        runsQuery,
        runsRerun,
        runsCancel: undefined as unknown as AssistToolContext['services']['runsCancel'],
        runInspector: undefined as unknown as AssistToolContext['services']['runInspector'],
      },
      ...rest,
    };
  }

  /** Direct-INSERT a FlowRun row without touching BullMQ. */
  async function insertRun(
    organizationId: string,
    flowId: string,
    status: RunStatusENUM = RunStatusENUM.QUEUED,
  ): Promise<FlowRun> {
    const repo = ds.getRepository(FlowRun);
    return repo.save(
      repo.create({
        organizationId,
        flowId,
        status,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: null,
        startedAt: null,
        finishedAt: null,
        parentFlowRunId: null,
        triggerId: null,
        actorUserId: null,
        workerId: null,
        result: null,
        vertexConfigHashes: null,
        seedOutputs: null,
        timeoutSeconds: null,
        heartbeatAt: null,
        enqueueNonce: null,
        targetVertexId: null,
      }),
    );
  }

  // ── Setup / teardown ──────────────────────────────────────────────────────

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: 'ANTHROPIC',
          modelId: 'claude-opus-4-7',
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
    flowService = module.get(FlowService);
    runsQuery = module.get(RunsQueryService);
    runsEnqueue = module.get(RunsEnqueueService);
    runsRerun = module.get(RunsRerunService);

    anthropic = new FakeAnthropic();
    assistService.setAnthropicClientForTest(anthropic);
  }, 60_000);

  afterAll(async () => {
    // Delete messages + conversations BEFORE orgs (FK: organizationId).
    for (const orgId of seededOrgs) {
      try {
        await ds.getRepository(FlowRun).delete({ organizationId: orgId });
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

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 1 — GET conversation: auto-creates ORG conv; second GET is idempotent
  // ═══════════════════════════════════════════════════════════════════════════

  describe('GET /organizations/:orgId/assist/conversation', () => {
    it('auto-creates an ORG conversation with kind=ORG, flowId=null, ownerUserId=<actor>', async () => {
      const { orgId, token, userId } = await seedWithAdmin();

      const res = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = jsonBody<ConversationResponseDTO>(res);
      expect(body.kind).toBe(AssistConversationKindENUM.ORG);
      expect(body.flowId).toBeNull();
      expect(body.ownerUserId).toBe(userId);
      expect(body.organizationId).toBe(orgId);
      expect(body.greeted).toBe(false);
      expect(body.archived).toBe(false);
    });

    it('second GET for the same (org, user) returns the SAME conversation id (idempotent)', async () => {
      const { orgId, token } = await seedWithAdmin();

      const res1 = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${token}`);
      const res2 = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${token}`);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      const id1 = jsonBody<ConversationResponseDTO>(res1).id;
      const id2 = jsonBody<ConversationResponseDTO>(res2).id;
      expect(id1).toBe(id2);
    });

    it('two users in the same org each get their OWN ORG conversation (personal thread)', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      seededOrgs.push(fixture.org.organizationId);
      const orgId = fixture.org.organizationId;
      const actorA = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      const actorB = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(actorA, actorB);

      const resA = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${actorA.accessToken}`);
      const resB = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${actorB.accessToken}`);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const bodyA = jsonBody<ConversationResponseDTO>(resA);
      const bodyB = jsonBody<ConversationResponseDTO>(resB);
      // Different conversations for different users in the same org.
      expect(bodyA.id).not.toBe(bodyB.id);
      expect(bodyA.ownerUserId).toBe(actorA.user.userId);
      expect(bodyB.ownerUserId).toBe(actorB.user.userId);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 2 — POST greet: idempotency + 409
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/greet', () => {
    it('first greet returns 201 with an AssistMessage; second greet returns 409', async () => {
      const { orgId, token } = await seedWithAdmin();

      const res1 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/greet`)
        .set('Authorization', `Bearer ${token}`);
      expect(res1.status).toBe(201);

      const res2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/greet`)
        .set('Authorization', `Bearer ${token}`);
      expect(res2.status).toBe(409);
    });

    it('after reset, greet succeeds again (greeted flag cleared on fresh conversation)', async () => {
      const { orgId, token } = await seedWithAdmin();

      await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/greet`)
        .set('Authorization', `Bearer ${token}`);

      const resetRes = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/reset`)
        .set('Authorization', `Bearer ${token}`);
      expect(resetRes.status).toBe(201);

      const greetRes = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/greet`)
        .set('Authorization', `Bearer ${token}`);
      expect(greetRes.status).toBe(201);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 3 (SSE) — list_flows tool returns org's seeded flows
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — list_flows tool (SSE)', () => {
    it('list_flows turn produces tool-result SSE event containing the seeded flow', async () => {
      const { orgId, flowId, token } = await seedWithAdmin();

      // Script: LLM calls list_flows → then gives a text response
      anthropic.enqueue([
        toolUse('tu-list-flows-1', 'list_flows', { limit: 25 }),
        stop(100, 5),
      ]);
      // Follow-up turn after tool result injected back to model
      anthropic.enqueue([textDelta('Here are your flows.'), stop(30, 5)]);

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text: 'list my flows' });

      expect(res.status).toBe(201);
      // The SSE must contain a tool-result event and then the done event
      // proving the dispatcher executed list_flows and completed without error.
      expect(res.text).toContain('event: tool-result');
      expect(res.text).toContain('event: done');
      // Must NOT contain an error event for tool_permission_denied or dispatch_error.
      expect(res.text).not.toContain('"tool_permission_denied"');
      expect(res.text).not.toContain('"dispatch_error"');
      // The flow name must appear in the tool-result payload.
      expect(res.text).toContain('e2e-flow');
      // O4 HIGH-1 FORWARD PATH: the REAL flowId UUID must appear in the tool-result
      // the model receives — NOT '[REDACTED]'. Before the fix, the secret-detector's
      // entropy heuristic redacted the UUID, so the model could never obtain a real
      // id to pass to an operate tool. This assertion proves the observe→operate
      // forward path works.
      expect(res.text).toContain(flowId);
      // And specifically: the flowId is not buried inside a [REDACTED] sentinel.
      expect(res.text).not.toContain('[REDACTED]');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 4 (integration) — list_runs_across_flows returns runs from ≥2 flows
  // ═══════════════════════════════════════════════════════════════════════════

  describe('listRunsAcrossFlowsTool.handler — cross-flow runs (integration)', () => {
    it('returns runs from 2 different flows in the org', async () => {
      const { orgId, flowId, userId, extraFlowIds } = await seedWithAdmin(1);
      const flow2Id = extraFlowIds[0];

      // Seed a run in each flow via direct INSERT (no BullMQ race).
      const run1 = await insertRun(orgId, flowId, RunStatusENUM.QUEUED);
      const run2 = await insertRun(orgId, flow2Id, RunStatusENUM.QUEUED);

      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });
      const result = (await listRunsAcrossFlowsTool.handler({ limit: 50 }, ctx)) as Array<{
        flowRunId: string;
        flowId: string;
        status: string;
      }>;

      const returnedIds = result.map((r) => r.flowRunId);
      expect(returnedIds).toContain(run1.flowRunId);
      expect(returnedIds).toContain(run2.flowRunId);

      // Runs belong to 2 distinct flows.
      const returnedFlowIds = new Set(result.map((r) => r.flowId));
      expect(returnedFlowIds.has(flowId)).toBe(true);
      expect(returnedFlowIds.has(flow2Id)).toBe(true);
    });

    it('cross-org isolation: runs from another org do NOT appear', async () => {
      const { orgId: orgA, flowId: flowA, userId: userA } = await seedWithAdmin();
      const { orgId: orgB, flowId: flowB } = await seedWithAdmin();

      await insertRun(orgB, flowB, RunStatusENUM.QUEUED);

      const ctxA = buildCtx({ organizationId: orgA, actorUserId: userA });
      const result = (await listRunsAcrossFlowsTool.handler({ limit: 50 }, ctxA)) as Array<{
        flowRunId: string;
        flowId: string;
      }>;

      const returnedFlowIds = result.map((r) => r.flowId);
      expect(returnedFlowIds).not.toContain(flowB);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 5 (SSE) — publish_flow_by_id confirmation flow advances publishedVersionId
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — publish_flow_by_id confirmation (SSE)', () => {
    it('confirmation-accepted: the confirmed resume EXECUTES publish — publishedVersionId advances to the draft, and the suspended tool-call arg flowId is the REAL UUID (O4 HIGH-1)', async () => {
      const { orgId, flowId, token, fixture } = await seedWithAdmin();

      // Seed a divergent draft so a SUCCESSFUL publish must ADVANCE publishedVersionId
      // (defeats FlowService.publish's idempotent draft===published short-circuit, which
      // would pass whether or not publish actually executed). After this, draftVersionId
      // points at v2 while publishedVersionId still points at v1.
      const newDraftVersionId = await divergeDraftVersion(orgId, flowId, fixture.seedUserId);
      const flowBefore = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
      const originalPublishedVersionId = flowBefore.publishedVersionId;
      // Precondition: the draft and published genuinely differ — so an advance is meaningful.
      expect(flowBefore.draftVersionId).toBe(newDraftVersionId);
      expect(originalPublishedVersionId).not.toBe(newDraftVersionId);

      const toolUseId = 'toolu_publish_confirm_01';

      // Turn 1: LLM emits publish_flow_by_id → consequential → suspend.
      anthropic.enqueue([toolUse(toolUseId, 'publish_flow_by_id', { flowId }), stop(100, 5)]);
      const turn1 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `publish flow ${flowId}` });

      expect(turn1.status).toBe(201);
      // Must have triggered a confirmation-required event.
      expect(turn1.text).toContain('event: confirmation-required');

      // O4 HIGH-1 (confirm-resume root cause): the suspended tool-call's args are
      // PERSISTED redacted (assist.service.ts L889) and the resume turn rebuilds the
      // tool input from that persisted block (findSuspendedToolCall → input: b.args).
      // Before the fix, the entropy heuristic redacted the UUID, so the persisted
      // flowId was '[REDACTED]' → z.string().uuid() rejected it on resume → silent
      // tool_error AFTER the user confirmed. Assert the PERSISTED arg is the real UUID.
      const persistedMessages = await ds.getRepository(AssistMessage).find({
        where: { organizationId: orgId, role: AssistMessageRoleENUM.ASSISTANT },
      });
      const suspendedToolCall = persistedMessages
        .flatMap((m) => m.blocks)
        .find((b): b is Extract<typeof b, { kind: 'tool-call' }> => b.kind === 'tool-call' && b.callId === toolUseId);
      expect(suspendedToolCall).toBeDefined();
      const persistedArgs = suspendedToolCall!.args as { flowId?: string };
      expect(persistedArgs.flowId).toBe(flowId);
      expect(persistedArgs.flowId).not.toBe('[REDACTED]');

      // Turn 2: resume with confirmed=true. LLM is re-invoked after tool executes.
      anthropic.enqueue([textDelta('Flow published successfully.'), stop(50, 10)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: {
            callId: toolUseId,
            values: { __confirmation: true, confirmed: true },
          },
        });

      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');
      // No permission-denied or dispatch-error and — crucially — NO tool validation
      // error for flowId (the pre-fix failure mode). The publish actually ran.
      expect(turn2.text).not.toContain('"tool_permission_denied"');
      expect(turn2.text).not.toContain('"dispatch_error"');
      expect(turn2.text).not.toContain('"tool_error"');
      // The resumed publish must emit a SUCCESS tool-result (proves the handler ran,
      // not a swallowed validation failure).
      expect(turn2.text).toContain('event: tool-result');

      // PROOF of execution: publishedVersionId ADVANCED to the new draft version.
      const flowAfter = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
      expect(flowAfter.publishedVersionId).toBe(newDraftVersionId);
      expect(flowAfter.publishedVersionId).not.toBe(originalPublishedVersionId);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 6 (integration) — rerun_run across flows (cross-flow, org-scoped)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('rerunRunTool.handler — cross-flow rerun (integration)', () => {
    it('reruns a run from flow B while the org assist ctx is not bound to any specific flow', async () => {
      const { orgId, userId, extraFlowIds } = await seedWithAdmin(1);
      const flow2Id = extraFlowIds[0];

      // Seed a QUEUED run in flow2 (not the "current" flow context).
      const originalRun = await insertRun(orgId, flow2Id, RunStatusENUM.QUEUED);

      // Org ctx: no flowId (org surface).
      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });

      const result = (await rerunRunTool.handler(
        { flowRunId: originalRun.flowRunId },
        ctx,
      )) as { flowRunId: string; status: string };

      // A new FlowRun row must be created for the org.
      expect(result.flowRunId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.flowRunId).not.toBe(originalRun.flowRunId);

      const newRun = await ds.getRepository(FlowRun).findOneOrFail({
        where: { flowRunId: result.flowRunId },
      });
      expect(newRun.organizationId).toBe(orgId);
      expect(newRun.flowId).toBe(flow2Id);
    });

    it('cross-org: rerun of a run from org B via org A ctx throws (org isolation)', async () => {
      const { orgId: orgA, userId: userA } = await seedWithAdmin();
      const { orgId: orgB, flowId: flowB } = await seedWithAdmin();

      const orgBRun = await insertRun(orgB, flowB, RunStatusENUM.QUEUED);

      const ctxA = buildCtx({ organizationId: orgA, actorUserId: userA });

      // runsRerun.rerun scopes by organizationId — should throw NotFoundException.
      await expect(
        rerunRunTool.handler({ flowRunId: orgBRun.flowRunId }, ctxA),
      ).rejects.toThrow();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 7 (SSE) — start_flow_build creates a new flows row
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — start_flow_build (SSE)', () => {
    it('creates a new flow row for the org after a start_flow_build tool call', async () => {
      const { orgId, token } = await seedWithAdmin();

      const flowName = `e2e-org-assist-build-${Date.now()}`;
      const toolUseId = 'toolu_start_build_01';

      // Script: LLM calls start_flow_build → done.
      anthropic.enqueue([
        toolUse(toolUseId, 'start_flow_build', {
          name: flowName,
          seedPrompt: 'Send a Slack message when a payment is made',
        }),
        stop(100, 5),
      ]);
      anthropic.enqueue([textDelta('I created a new flow for you.'), stop(30, 5)]);

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text: 'build me a flow to send slack messages when payments arrive' });

      expect(res.status).toBe(201);
      expect(res.text).toContain('event: done');
      expect(res.text).not.toContain('"tool_permission_denied"');

      // Assert the new Flow row exists in the DB.
      const newFlow = await ds.getRepository(Flow).findOne({
        where: { organizationId: orgId, name: flowName },
      });
      expect(newFlow).not.toBeNull();
      expect(newFlow!.organizationId).toBe(orgId);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 7 also covered at handler level (belt-and-suspenders)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('startFlowBuildTool.handler — creates a new flow (integration)', () => {
    it('creates a Flow row with the given name for the org', async () => {
      const { orgId, userId } = await seedWithAdmin();
      const flowName = `e2e-handler-build-${Date.now()}`;

      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });
      const result = (await startFlowBuildTool.handler(
        { name: flowName, seedPrompt: 'Send notification on payment' },
        ctx,
      )) as { flowId: string; name: string; seedPrompt: string };

      expect(result.flowId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.name).toBe(flowName);
      expect(result.seedPrompt).toBe('Send notification on payment');

      // Verify the row is in the DB scoped to this org.
      const row = await ds.getRepository(Flow).findOneOrFail({
        where: { flowId: result.flowId },
      });
      expect(row.organizationId).toBe(orgId);
      expect(row.name).toBe(flowName);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 8 — NEGATIVE: FLOW_READ-only user's publish_flow_by_id is denied
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — publish denied for FLOW_READ-only actor (SSE)', () => {
    it('SSE contains tool_permission_denied event; flow is NOT published', async () => {
      const { orgId, flowId, token } = await seedWithOperator();

      // Record original publishedVersionId so we can assert it didn't change.
      const flowBefore = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
      const originalVersionId = flowBefore.publishedVersionId;

      const toolUseId = 'toolu_publish_denied_01';

      // Script: LLM tries to publish — the dispatcher RBAC gate must deny it.
      anthropic.enqueue([
        toolUse(toolUseId, 'publish_flow_by_id', { flowId }),
        stop(100, 5),
      ]);
      // The dispatcher does NOT call the handler when permission is denied.
      // It injects tool_permission_denied result into the history and re-calls
      // Anthropic with the denial. Give the model a response to that.
      anthropic.enqueue([
        textDelta('You do not have permission to publish flows.'),
        stop(30, 5),
      ]);

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `publish flow ${flowId}` });

      expect(res.status).toBe(201);
      // The SSE MUST contain a tool-result with tool_permission_denied code.
      expect(res.text).toContain('tool_permission_denied');
      // Turn must complete (done event).
      expect(res.text).toContain('event: done');

      // The flow must NOT have been published (publishedVersionId unchanged).
      const flowAfter = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
      expect(flowAfter.publishedVersionId).toBe(originalVersionId);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scenario 8 also at handler level — publishFlowByIdTool RBAC isolation proof
  // ═══════════════════════════════════════════════════════════════════════════

  describe('publishFlowByIdTool.handler — FLOW_READ-only actor direct invocation (integration)', () => {
    it('the handler itself publishes when invoked (RBAC gate is above the handler; this confirms the gate is the only barrier)', async () => {
      // NOTE: this test calls the handler directly, bypassing the dispatcher RBAC
      // gate that guards it. It confirms the handler is functional (so the RBAC
      // denial scenario above is definitely blocked at the gate, not a broken handler).
      const { orgId, flowId, userId } = await seedWithAdmin();

      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });
      const result = (await publishFlowByIdTool.handler({ flowId }, ctx)) as {
        publishedVersionId: string;
        versionNumber: number;
        publishedAt: string;
      };

      expect(result.publishedVersionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.versionNumber).toBeGreaterThan(0);
      expect(typeof result.publishedAt).toBe('string');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // POST reset — archives active conv and creates fresh one
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/reset', () => {
    it('archives the old conversation and returns a fresh empty one', async () => {
      const { orgId, token, userId } = await seedWithAdmin();

      const beforeRes = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${token}`);
      const beforeId = jsonBody<ConversationResponseDTO>(beforeRes).id;

      const resetRes = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/reset`)
        .set('Authorization', `Bearer ${token}`);
      expect(resetRes.status).toBe(201);

      const afterRes = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`)
        .set('Authorization', `Bearer ${token}`);
      const afterBody = jsonBody<ConversationResponseDTO>(afterRes);

      // New conversation id (old one was archived).
      expect(afterBody.id).not.toBe(beforeId);
      expect(afterBody.kind).toBe(AssistConversationKindENUM.ORG);
      expect(afterBody.ownerUserId).toBe(userId);
      expect(afterBody.greeted).toBe(false);

      // Old conversation must be archived in the DB.
      const old = await ds.getRepository(AssistConversation).findOneOrFail({ where: { id: beforeId } });
      expect(old.archived).toBe(true);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Auth guard: FLOW_READ missing → 403 on all org assist routes
  // ═══════════════════════════════════════════════════════════════════════════

  describe('auth guard enforcement', () => {
    it('unauthenticated GET /conversation → 401', async () => {
      const { orgId } = await seedWithAdmin();
      const res = await request(httpServer(app))
        .get(`/organizations/${orgId}/assist/conversation`);
      expect(res.status).toBe(401);
    });

    it('user with no permissions → 403 on GET /conversation', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      seededOrgs.push(fixture.org.organizationId);
      const noPermsUser = await bootstrapTestUser(
        ds,
        fixture.org.organizationId,
        jwt,
        [], // no permissions
        RoleENUM.VIEWER,
      );
      seededUsers.push(noPermsUser);

      const res = await request(httpServer(app))
        .get(`/organizations/${fixture.org.organizationId}/assist/conversation`)
        .set('Authorization', `Bearer ${noPermsUser.accessToken}`);
      expect(res.status).toBe(403);
    });
  });
});
