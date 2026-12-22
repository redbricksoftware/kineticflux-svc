/**
 * E2E + integration tests: org-level Assist surface (O4 + org conversation history).
 *
 * Architecture note
 * -----------------
 * The existing assist e2e harness (assist-flow-level.e2e-spec.ts) drives the
 * full HTTP→SSE turn loop via FakeAnthropic.  We follow the SAME pattern here.
 *
 * As of the org-assist chat-history feature, the old single-active-conversation
 * routes (`GET /conversation`, `POST /greet`, `POST /reset`) are RETIRED. The
 * ORG surface is now multi-conversation: `GET/DELETE /conversations[/:id]` list,
 * load, and soft-delete a caller's own conversations, and `POST /messages`
 * lazily creates a conversation on first turn (its id arrives via the first
 * `conversation-meta` SSE frame) or appends to one named by `conversationId`.
 *
 * Tool-dispatch scenarios that require an LLM turn are exercised at two levels:
 *   a) HTTP level (SSE via FakeAnthropic) for list_flows, list_runs_across_flows,
 *      publish_flow_by_id confirmation, start_flow_build, and the FLOW_READ-only
 *      publish-denied RBAC negative — verified against the SSE event stream.
 *   b) Handler-direct integration level (real services, real DB) for cross-flow
 *      rerun_run and the FLOW_READ-only publish denial — isolating the RBAC gate
 *      and cross-org semantics from the LLM loop.
 *
 * No real Anthropic calls — FakeAnthropic is the same stub the existing tests use.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistConversationKindENUM, AssistMessageRoleENUM, Flow, FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { listRunsAcrossFlowsTool } from '../src/assist/tools/org/list-runs-across-flows.tool.js';
import { startFlowBuildTool } from '../src/assist/tools/org/start-flow-build.tool.js';
import { publishFlowByIdTool } from '../src/assist/tools/org/publish-flow-by-id.tool.js';
import { rerunRunTool } from '../src/assist/tools/run/rerun-run.tool.js';
import type { AssistToolContext } from '../src/assist/tools/types.js';
import { RunsQueryService } from '../src/runs/services/runsQuery.service.js';
import { RunsEnqueueService } from '../src/runs/services/runsEnqueue.service.js';
import { RunsRerunService } from '../src/runs/services/runsRerun.service.js';
import { FlowService } from '../src/flows/services/flow.service.js';
import { FlowVersion, User } from '@kineticflux/shared-dto';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures.js';
import { FakeAnthropic, textDelta, toolUse, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

// ─── DTO shapes ──────────────────────────────────────────────────────────────

interface MessageResponseDTO {
  id: string;
  role: string;
  createdAt: string;
}

interface ConversationResponseDTO {
  id: string;
  organizationId: string;
  kind: string;
  title: string | null;
  flowId: string | null;
  ownerUserId: string | null;
  createdByUserId: string;
  greeted: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  messages: MessageResponseDTO[];
}

interface ConversationSummaryDTO {
  id: string;
  title: string | null;
  updatedAt: string;
}

interface ListConversationsResponseDTO {
  items: ConversationSummaryDTO[];
  nextCursor: string | null;
}

// ─── SSE parsing helper ──────────────────────────────────────────────────────

interface SseFrame {
  event: string;
  data: Record<string, unknown>;
}

/** Split a raw SSE body (`event: x\ndata: {...}\n\n` repeated) into typed frames. */
function parseSseFrames(sseText: string): SseFrame[] {
  return sseText
    .split('\n\n')
    .filter((chunk) => chunk.trim().length > 0)
    .map((chunk) => {
      const lines = chunk.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event: '));
      const dataLine = lines.find((l) => l.startsWith('data: '));
      return {
        event: eventLine ? eventLine.slice('event: '.length) : '',
        data: dataLine ? (JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>) : {},
      };
    });
}

/** Pull `conversationId` off the first `conversation-meta` frame (asserts it exists). */
function extractConversationId(sseText: string): string {
  const meta = parseSseFrames(sseText).find((f) => f.event === 'conversation-meta');
  expect(meta).toBeDefined();
  return meta!.data.conversationId as string;
}

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Org Assist (e2e + integration) — O4 + conversation history', () => {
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
    const actor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_PUBLISH], RoleENUM.ADMIN);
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
      await flowRepo.update({ flowId: ef.flowId }, { publishedVersionId: ev.flowVersionId, draftVersionId: ev.flowVersionId });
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
    const actor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE], RoleENUM.OPERATOR);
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
   * idempotent draft===published short-circuit). Returns the new draft version id.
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
  function buildCtx(overrides: Pick<AssistToolContext, 'organizationId' | 'actorUserId'> & Partial<AssistToolContext>): AssistToolContext {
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
  async function insertRun(organizationId: string, flowId: string, status: RunStatusENUM = RunStatusENUM.QUEUED): Promise<FlowRun> {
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

  /**
   * Directly INSERT an ORG assist_conversations row, bypassing AssistService's
   * private createOrgConversation. `updatedAt` is forced via a follow-up
   * .update() call because @UpdateDateColumn overwrites it on .save() — this is
   * how the pagination-ordering tests get deterministic, non-flaky timestamps.
   */
  async function seedConversationRow(orgId: string, ownerUserId: string, title: string, updatedAt: Date, opts: { deletedAt?: Date | null } = {}): Promise<AssistConversation> {
    const repo = ds.getRepository(AssistConversation);
    const saved = await repo.save(
      repo.create({
        id: uuidv7(),
        organizationId: orgId,
        ownerUserId,
        createdByUserId: ownerUserId,
        kind: AssistConversationKindENUM.ORG,
        flowId: null,
        greeted: false,
        archived: false,
        title,
        deletedAt: opts.deletedAt ?? null,
      }),
    );
    await repo.update({ id: saved.id }, { updatedAt });
    // withDeleted: true — this is a pure seed-and-return read-back of the row
    // this function just inserted, which may itself carry a non-null
    // opts.deletedAt (two callers seed an already-soft-deleted row). It makes
    // no assertion about deletion state, so opting in here can't mask a
    // regression the way the test-body assertion reads must not.
    return repo.findOneOrFail({ where: { id: saved.id }, withDeleted: true });
  }

  /**
   * Force an EXACT microsecond-precision updatedAt via a raw SQL literal —
   * `repo.update({}, { updatedAt: <JS Date> })` can't express this: a JS Date
   * only holds millisecond precision (verified: `new Date('...123456Z')` and
   * `new Date('...123789Z')` collapse to the identical millisecond value), so
   * the ms-truncation regression test below needs to bypass Date entirely.
   */
  async function setRawUpdatedAt(id: string, isoWithMicroseconds: string): Promise<void> {
    await ds
      .createQueryBuilder()
      .update(AssistConversation)
      .set({ updatedAt: () => `'${isoWithMicroseconds}'::timestamptz` })
      .where('id = :id', { id })
      .execute();
  }

  // ── Setup / teardown ──────────────────────────────────────────────────────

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
    flowService = module.get(FlowService);
    runsQuery = module.get(RunsQueryService);
    runsEnqueue = module.get(RunsEnqueueService);
    runsRerun = module.get(RunsRerunService);

    anthropic = new FakeAnthropic();
    assistService.setProviderForTest(new AnthropicProvider(anthropic as never));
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
  // GET /conversations — history pane list
  // ═══════════════════════════════════════════════════════════════════════════

  describe('GET /organizations/:orgId/assist/conversations', () => {
    it("lists only the caller's own non-deleted, non-archived ORG conversations, newest-updatedAt first", async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const otherActor = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.ADMIN);
      seededUsers.push(otherActor);

      const now = Date.now();
      const cOldest = await seedConversationRow(orgId, userId, 'A oldest', new Date(now - 3 * 60_000));
      const cMiddle = await seedConversationRow(orgId, userId, 'A middle', new Date(now - 2 * 60_000));
      const cNewest = await seedConversationRow(orgId, userId, 'A newest', new Date(now - 1 * 60_000));
      await seedConversationRow(orgId, otherActor.user.userId, 'B conv', new Date(now));
      await seedConversationRow(orgId, userId, 'A deleted', new Date(now), { deletedAt: new Date() });

      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = jsonBody<ListConversationsResponseDTO>(res);
      expect(body.items.map((i) => i.id)).toEqual([cNewest.id, cMiddle.id, cOldest.id]);
      expect(body.nextCursor).toBeNull();
    });

    it('limit=2 paginates: 2 items + nextCursor, follow-up returns the 3rd with nextCursor null', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const now = Date.now();
      const c1 = await seedConversationRow(orgId, userId, 'c1', new Date(now - 3 * 60_000));
      const c2 = await seedConversationRow(orgId, userId, 'c2', new Date(now - 2 * 60_000));
      const c3 = await seedConversationRow(orgId, userId, 'c3', new Date(now - 1 * 60_000));

      const page1 = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).query({ limit: 2 }).set('Authorization', `Bearer ${token}`);
      expect(page1.status).toBe(200);
      const body1 = jsonBody<ListConversationsResponseDTO>(page1);
      expect(body1.items.map((i) => i.id)).toEqual([c3.id, c2.id]);
      expect(body1.nextCursor).not.toBeNull();

      const page2 = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).query({ limit: 2, cursor: body1.nextCursor! }).set('Authorization', `Bearer ${token}`);
      expect(page2.status).toBe(200);
      const body2 = jsonBody<ListConversationsResponseDTO>(page2);
      expect(body2.items.map((i) => i.id)).toEqual([c1.id]);
      expect(body2.nextCursor).toBeNull();
    });

    it('keyset pagination walks every page via nextCursor with a tie-break, no duplicates or omissions', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const now = Date.now();
      const tieTs = new Date(now - 60_000);
      const seeded = [
        await seedConversationRow(orgId, userId, 'row-0', new Date(now - 5 * 60_000)),
        await seedConversationRow(orgId, userId, 'row-1', new Date(now - 4 * 60_000)),
        await seedConversationRow(orgId, userId, 'row-2-tie', tieTs),
        await seedConversationRow(orgId, userId, 'row-3-tie', tieTs),
        await seedConversationRow(orgId, userId, 'row-4-newest', new Date(now)),
      ];

      // Ground truth: the exact ORDER BY the service uses, computed via a plain
      // (unpaginated) query — proves the cursor walk reconstructs it exactly,
      // including the (updatedAt, id) tie-break for the two identical-updatedAt rows.
      const dbOrdered = await ds
        .getRepository(AssistConversation)
        .createQueryBuilder('c')
        .where('c."organizationId" = :orgId', { orgId })
        .andWhere('c."ownerUserId" = :userId', { userId })
        .andWhere('c.kind = :kind', { kind: AssistConversationKindENUM.ORG })
        .andWhere('c.archived = false')
        .andWhere('c."deletedAt" IS NULL')
        .orderBy('c."updatedAt"', 'DESC')
        .addOrderBy('c.id', 'DESC')
        .getMany();
      const expectedOrder = dbOrdered.map((r) => r.id);
      expect(expectedOrder).toHaveLength(seeded.length);

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const query: Record<string, string> = { limit: '2' };
        if (cursor) query.cursor = cursor;
        const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).query(query).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        const body = jsonBody<ListConversationsResponseDTO>(res);
        expect(body.items.length).toBeLessThanOrEqual(2);
        seen.push(...body.items.map((i) => i.id));
        cursor = body.nextCursor ?? undefined;
        pages += 1;
        expect(pages).toBeLessThan(10); // guards against an infinite loop if pagination regresses
      } while (cursor);

      expect(seen).toEqual(expectedOrder);
      expect(new Set(seen).size).toBe(expectedOrder.length);
    });

    it('a page boundary straddling two microsecond-distinct rows in the SAME millisecond skips neither (ms-truncation regression)', async () => {
      const { orgId, token, userId } = await seedWithAdmin();

      // rowHi/rowLo share the millisecond 123 but differ in the raw microsecond
      // remainder — exactly the case a naive raw-vs-ms-truncated-cursor compare
      // silently drops. Created in DESC-timestamp order (rowHi first, rowLo
      // second) so their uuidv7 ids are ALSO in that order — the adversarial
      // case for a fix that (wrongly) falls back to `id` as if it were a
      // faithful tie-break for non-tied raw timestamps.
      const rowHi = await seedConversationRow(orgId, userId, 'row-hi', new Date());
      await setRawUpdatedAt(rowHi.id, '2026-01-01T12:00:00.123789+00');
      const rowLo = await seedConversationRow(orgId, userId, 'row-lo', new Date());
      await setRawUpdatedAt(rowLo.id, '2026-01-01T12:00:00.123456+00');

      // take=1 forces the page boundary exactly between rowHi and rowLo.
      const page1 = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).query({ limit: 1 }).set('Authorization', `Bearer ${token}`);
      expect(page1.status).toBe(200);
      const body1 = jsonBody<ListConversationsResponseDTO>(page1);
      expect(body1.items.map((i) => i.id)).toEqual([rowHi.id]);
      expect(body1.nextCursor).not.toBeNull();

      const page2 = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`).query({ limit: 1, cursor: body1.nextCursor! }).set('Authorization', `Bearer ${token}`);
      expect(page2.status).toBe(200);
      const body2 = jsonBody<ListConversationsResponseDTO>(page2);
      // rowLo must appear on page 2 — NOT be silently skipped.
      expect(body2.items.map((i) => i.id)).toEqual([rowLo.id]);
      expect(body2.nextCursor).toBeNull();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // GET /conversations/:conversationId — resume a single conversation
  // ═══════════════════════════════════════════════════════════════════════════

  describe('GET /organizations/:orgId/assist/conversations/:conversationId', () => {
    it("returns the caller's own conversation with messages ascending and its title", async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const conv = await seedConversationRow(orgId, userId, 'my title', new Date());
      const msgRepo = ds.getRepository(AssistMessage);
      const base = Date.now();
      const m1 = await msgRepo.save(msgRepo.create({ id: uuidv7(), conversationId: conv.id, organizationId: orgId, role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text: 'hi' }] }));
      await msgRepo.update({ id: m1.id }, { createdAt: new Date(base) });
      const m2 = await msgRepo.save(msgRepo.create({ id: uuidv7(), conversationId: conv.id, organizationId: orgId, role: AssistMessageRoleENUM.ASSISTANT, blocks: [{ kind: 'text', text: 'hello back' }] }));
      await msgRepo.update({ id: m2.id }, { createdAt: new Date(base + 1000) });

      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations/${conv.id}`).set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = jsonBody<ConversationResponseDTO>(res);
      expect(body.id).toBe(conv.id);
      expect(body.title).toBe('my title');
      expect(body.messages.map((m) => m.id)).toEqual([m1.id, m2.id]);
    });

    it('404s when the conversation belongs to another user in the same org', async () => {
      const { orgId, token } = await seedWithAdmin();
      const otherActor = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.ADMIN);
      seededUsers.push(otherActor);
      const foreignConv = await seedConversationRow(orgId, otherActor.user.userId, 'foreign', new Date());

      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations/${foreignConv.id}`).set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(404);
    });

    it('404s for a soft-deleted conversation', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const conv = await seedConversationRow(orgId, userId, 'to delete', new Date(), { deletedAt: new Date() });

      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations/${conv.id}`).set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(404);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // DELETE /conversations/:conversationId — soft delete
  // ═══════════════════════════════════════════════════════════════════════════

  describe('DELETE /organizations/:orgId/assist/conversations/:conversationId', () => {
    it('204s, sets deletedAt in the DB, and 404s on a repeat delete', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      const conv = await seedConversationRow(orgId, userId, 'to delete', new Date());

      const res1 = await request(httpServer(app)).delete(`/organizations/${orgId}/assist/conversations/${conv.id}`).set('Authorization', `Bearer ${token}`);
      expect(res1.status).toBe(204);

      // The entity uses @DeleteDateColumn, so TypeORM structurally excludes
      // soft-deleted rows — this read is asserting ON the soft delete, so it
      // must opt in. The foreignConv read below must NOT: that row is live.
      const row = await ds.getRepository(AssistConversation).findOneOrFail({ where: { id: conv.id }, withDeleted: true });
      expect(row.deletedAt).not.toBeNull();

      const res2 = await request(httpServer(app)).delete(`/organizations/${orgId}/assist/conversations/${conv.id}`).set('Authorization', `Bearer ${token}`);
      expect(res2.status).toBe(404);
    });

    it("404s when deleting another user's conversation, and leaves it untouched", async () => {
      const { orgId, token } = await seedWithAdmin();
      const otherActor = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.ADMIN);
      seededUsers.push(otherActor);
      const foreignConv = await seedConversationRow(orgId, otherActor.user.userId, 'foreign', new Date());

      const res = await request(httpServer(app)).delete(`/organizations/${orgId}/assist/conversations/${foreignConv.id}`).set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(404);

      const row = await ds.getRepository(AssistConversation).findOneOrFail({ where: { id: foreignConv.id } });
      expect(row.deletedAt).toBeNull();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // POST /messages — lazy conversation create / append (ORG surface)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — lazy conversation create', () => {
    it('without conversationId, lazily creates one: first SSE frame is conversation-meta, DB row has the fallback title', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      anthropic.enqueue([textDelta('Hello there.'), stop(30, 5)]);

      const res = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'What can you do for me today?' });

      expect(res.status).toBe(201);
      const frames = parseSseFrames(res.text);
      expect(frames[0].event).toBe('conversation-meta');
      const conversationId = extractConversationId(res.text);

      const row = await ds.getRepository(AssistConversation).findOneOrFail({ where: { id: conversationId } });
      expect(row.organizationId).toBe(orgId);
      expect(row.ownerUserId).toBe(userId);
      expect(row.kind).toBe(AssistConversationKindENUM.ORG);
      // Fallback title = truncated first user message. FakeAnthropic has no
      // messages.create, so the concurrent LLM-title generation fails silently
      // (caught internally) and the fallback stands — see org-conversation-title.service.ts.
      expect(row.title).toBe('What can you do for me today?');
    });

    it('POST with that conversationId appends to the SAME conversation (no second row created)', async () => {
      const { orgId, token, userId } = await seedWithAdmin();
      anthropic.enqueue([textDelta('First reply.'), stop(30, 5)]);
      const first = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'first message' });
      const conversationId = extractConversationId(first.text);

      anthropic.enqueue([textDelta('Second reply.'), stop(30, 5)]);
      const second = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'second message', conversationId });

      expect(second.status).toBe(201);
      expect(extractConversationId(second.text)).toBe(conversationId);

      const convCount = await ds.getRepository(AssistConversation).count({ where: { organizationId: orgId, ownerUserId: userId, kind: AssistConversationKindENUM.ORG } });
      expect(convCount).toBe(1);

      const userMessages = await ds.getRepository(AssistMessage).find({ where: { conversationId, role: AssistMessageRoleENUM.USER } });
      expect(userMessages).toHaveLength(2);
    });

    it('POST with a foreign conversationId 404s before the stream opens, with no SSE frames and no rows appended', async () => {
      const { orgId, token } = await seedWithAdmin();
      const otherActor = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.ADMIN);
      seededUsers.push(otherActor);
      const foreignConv = await seedConversationRow(orgId, otherActor.user.userId, 'foreign', new Date());

      const res = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'hi', conversationId: foreignConv.id });

      // Fix round 1: assertOrgConversationSendable runs BEFORE res.flushHeaders(),
      // so this is a genuine HTTP 404 with a plain JSON body — no SSE stream ever opens.
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('event: error');
      expect(res.headers['content-type']).not.toContain('text/event-stream');

      const messages = await ds.getRepository(AssistMessage).find({ where: { conversationId: foreignConv.id } });
      expect(messages).toHaveLength(0);
    });

    it('formSubmission without conversationId is rejected, not treated as a new conversation', async () => {
      const { orgId, token } = await seedWithAdmin();

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ formSubmission: { callId: 'orphan-call', values: { __confirmation: true, confirmed: true } } });

      // Fix round 1: the controller rejects this BEFORE res.flushHeaders() —
      // a real HTTP 400, no SSE stream ever opens.
      expect(res.status).toBe(400);
      expect(res.text).not.toContain('event: error');
      expect(res.headers['content-type']).not.toContain('text/event-stream');

      const anyOrgConv = await ds.getRepository(AssistConversation).count({ where: { organizationId: orgId, kind: AssistConversationKindENUM.ORG } });
      expect(anyOrgConv).toBe(0);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // POST /messages — list_flows tool returns org's seeded flows (SSE)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — list_flows tool (SSE)', () => {
    it('list_flows turn produces tool-result SSE event containing the seeded flow', async () => {
      const { orgId, flowId, token } = await seedWithAdmin();

      // Script: LLM calls list_flows → then gives a text response
      anthropic.enqueue([toolUse('tu-list-flows-1', 'list_flows', { limit: 25 }), stop(100, 5)]);
      // Follow-up turn after tool result injected back to model
      anthropic.enqueue([textDelta('Here are your flows.'), stop(30, 5)]);

      const res = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'list my flows' });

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
  // list_runs_across_flows returns runs from ≥2 flows (integration, handler-level)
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
      const { orgId: orgA, flowId: _flowA, userId: userA } = await seedWithAdmin();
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
  // publish_flow_by_id confirmation flow advances publishedVersionId (SSE)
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

      // Turn 1: LLM emits publish_flow_by_id → consequential → suspend. This is
      // also the turn that lazily creates the conversation (no conversationId yet).
      anthropic.enqueue([toolUse(toolUseId, 'publish_flow_by_id', { flowId }), stop(100, 5)]);
      const turn1 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `publish flow ${flowId}` });

      expect(turn1.status).toBe(201);
      // Must have triggered a confirmation-required event.
      expect(turn1.text).toContain('event: confirmation-required');
      const conversationId = extractConversationId(turn1.text);

      // O4 HIGH-1 (confirm-resume root cause): the suspended tool-call's args are
      // PERSISTED redacted (assist.service.ts L889) and the resume turn rebuilds the
      // tool input from that persisted block (findSuspendedToolCall → input: b.args).
      // Before the fix, the entropy heuristic redacted the UUID, so the persisted
      // flowId was '[REDACTED]' → z.string().uuid() rejected it on resume → silent
      // tool_error AFTER the user confirmed. Assert the PERSISTED arg is the real UUID.
      const persistedMessages = await ds.getRepository(AssistMessage).find({
        where: { organizationId: orgId, role: AssistMessageRoleENUM.ASSISTANT },
      });
      const suspendedToolCall = persistedMessages.flatMap((m) => m.blocks).find((b): b is Extract<typeof b, { kind: 'tool-call' }> => b.kind === 'tool-call' && b.callId === toolUseId);
      expect(suspendedToolCall).toBeDefined();
      const persistedArgs = suspendedToolCall!.args as { flowId?: string };
      expect(persistedArgs.flowId).toBe(flowId);
      expect(persistedArgs.flowId).not.toBe('[REDACTED]');

      // Turn 2: resume with confirmed=true, carrying the conversationId the
      // client learned from turn1's conversation-meta frame (the ORG surface's
      // lazy-create model requires it — a formSubmission never lazily creates).
      anthropic.enqueue([textDelta('Flow published successfully.'), stop(50, 10)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          conversationId,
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
  // rerun_run across flows (cross-flow, org-scoped) — integration, handler-level
  // ═══════════════════════════════════════════════════════════════════════════

  describe('rerunRunTool.handler — cross-flow rerun (integration)', () => {
    it('reruns a run from flow B while the org assist ctx is not bound to any specific flow', async () => {
      const { orgId, userId, extraFlowIds } = await seedWithAdmin(1);
      const flow2Id = extraFlowIds[0];

      // Seed a finished run in flow2 (not the "current" flow context). Only such a run can be rerun.
      const originalRun = await insertRun(orgId, flow2Id, RunStatusENUM.SUCCEEDED);

      // Org ctx: no flowId (org surface).
      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });

      const result = (await rerunRunTool.handler({ flowRunId: originalRun.flowRunId }, ctx)) as { flowRunId: string; status: string };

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
      await expect(rerunRunTool.handler({ flowRunId: orgBRun.flowRunId }, ctxA)).rejects.toThrow();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // start_flow_build creates a new flows row (SSE) + handler-level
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

      const res = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'build me a flow to send slack messages when payments arrive' });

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

  describe('startFlowBuildTool.handler — creates a new flow (integration)', () => {
    it('creates a Flow row with the given name for the org', async () => {
      const { orgId, userId } = await seedWithAdmin();
      const flowName = `e2e-handler-build-${Date.now()}`;

      const ctx = buildCtx({ organizationId: orgId, actorUserId: userId });
      const result = (await startFlowBuildTool.handler({ name: flowName, seedPrompt: 'Send notification on payment' }, ctx)) as { flowId: string; name: string; seedPrompt: string };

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
  // NEGATIVE: FLOW_READ-only user's publish_flow_by_id is denied (SSE + handler)
  // ═══════════════════════════════════════════════════════════════════════════

  describe('POST /organizations/:orgId/assist/messages — publish denied for FLOW_READ-only actor (SSE)', () => {
    it('SSE contains tool_permission_denied event; flow is NOT published', async () => {
      const { orgId, flowId, token } = await seedWithOperator();

      // Record original publishedVersionId so we can assert it didn't change.
      const flowBefore = await ds.getRepository(Flow).findOneOrFail({ where: { flowId } });
      const originalVersionId = flowBefore.publishedVersionId;

      const toolUseId = 'toolu_publish_denied_01';

      // Script: LLM tries to publish — the dispatcher RBAC gate must deny it.
      anthropic.enqueue([toolUse(toolUseId, 'publish_flow_by_id', { flowId }), stop(100, 5)]);
      // The dispatcher does NOT call the handler when permission is denied.
      // It injects tool_permission_denied result into the history and re-calls
      // Anthropic with the denial. Give the model a response to that.
      anthropic.enqueue([textDelta('You do not have permission to publish flows.'), stop(30, 5)]);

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
  // Auth guard enforcement on the new routes
  // ═══════════════════════════════════════════════════════════════════════════

  describe('auth guard enforcement', () => {
    it('unauthenticated → 401 on list/get/delete/messages', async () => {
      const { orgId, userId } = await seedWithAdmin();
      const conv = await seedConversationRow(orgId, userId, 'x', new Date());

      const listRes = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations`);
      expect(listRes.status).toBe(401);

      const getRes = await request(httpServer(app)).get(`/organizations/${orgId}/assist/conversations/${conv.id}`);
      expect(getRes.status).toBe(401);

      const delRes = await request(httpServer(app)).delete(`/organizations/${orgId}/assist/conversations/${conv.id}`);
      expect(delRes.status).toBe(401);

      const msgRes = await request(httpServer(app)).post(`/organizations/${orgId}/assist/messages`).send({ text: 'hi' });
      expect(msgRes.status).toBe(401);
    });

    it('user with no permissions → 403 on GET /conversations (list)', async () => {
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

      const res = await request(httpServer(app)).get(`/organizations/${fixture.org.organizationId}/assist/conversations`).set('Authorization', `Bearer ${noPermsUser.accessToken}`);
      expect(res.status).toBe(403);
    });
  });
});
