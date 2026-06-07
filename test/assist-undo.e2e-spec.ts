import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistUndoSnapshot } from '../src/assist/entities/assist-undo-snapshot.entity.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { stableGraphHash } from '../src/assist/services/stable-graph-hash.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures.js';

interface UndoAvailabilityBody {
  available: boolean;
  messageId?: string;
  preGraph?: unknown;
  currentGraph?: unknown;
}

interface UndoResultBody {
  revertedGraph: unknown;
}

/**
 * End-to-end suite for the GET/POST /organizations/:orgId/flows/:flowId/assist/undo routes.
 * Uses real Postgres (kineticflux_svc_test) + full NestJS pipeline. Seeds the
 * assist_undo_snapshots table directly to avoid spinning up a real Anthropic stream.
 *
 * Modelled on assist-flow-level.e2e-spec.ts.
 */
describe('Assist Undo (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  /**
   * Seed an org + flow with a specific draft graph (via opts.flowGraph) and
   * bootstrap an ADMIN user with FLOW_EDIT + FLOW_READ.
   */
  async function seedScenario(opts: { flowGraph?: typeof EMPTY_FLOW_GRAPH } = {}): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    fixture: SeededFixture;
  }> {
    const fixture = await seedOrgAndFlow(ds, { flowGraph: opts.flowGraph ?? EMPTY_FLOW_GRAPH });
    seededOrgs.push(fixture.org.organizationId);
    const editor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    seededUsers.push(editor);
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: editor.accessToken,
      fixture,
    };
  }

  /**
   * Seed an active (non-archived) AssistConversation + one AssistUndoSnapshot
   * whose postGraphHash is the hash of `postGraph`.
   *
   * Returns the inserted conversationId and messageId for use in assertions.
   */
  async function seedConversationAndSnapshot(opts: {
    orgId: string;
    flowId: string;
    actorUserId: string;
    preGraph: typeof EMPTY_FLOW_GRAPH;
    postGraph: typeof EMPTY_FLOW_GRAPH;
  }): Promise<{ conversationId: string; messageId: string }> {
    const convRepo = ds.getRepository(AssistConversation);
    const snapRepo = ds.getRepository(AssistUndoSnapshot);

    const conv = await convRepo.save(
      convRepo.create({
        organizationId: opts.orgId,
        flowId: opts.flowId,
        createdByUserId: opts.actorUserId,
        greeted: false,
        archived: false,
      }),
    );

    // AssistUndoSnapshot.messageId is a plain uuid column with no DB-level FK
    // to assist_messages — any valid UUID is acceptable for test seeding.
    const messageId = randomUUID();
    const postGraphHash = stableGraphHash(opts.postGraph);
    await snapRepo.save(
      snapRepo.create({
        conversationId: conv.id,
        organizationId: opts.orgId,
        flowId: opts.flowId,
        messageId,
        preGraph: opts.preGraph,
        postGraphHash,
      } as Partial<AssistUndoSnapshot>),
    );

    return { conversationId: conv.id, messageId };
  }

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
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
  }, 60_000);

  afterAll(async () => {
    for (const orgId of seededOrgs) {
      try {
        await ds.getRepository(AssistUndoSnapshot).delete({ organizationId: orgId });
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

  // ─── Case 1: No snapshot → GET returns available:false; POST → 409 ──────────

  it('(1a) GET /assist/undo with no snapshot returns { available: false }', async () => {
    const { orgId, flowId, token } = await seedScenario();

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const body = jsonBody<UndoAvailabilityBody>(res);
    expect(body.available).toBe(false);
    expect(body.messageId).toBeUndefined();
    expect(body.preGraph).toBeUndefined();
    expect(body.currentGraph).toBeUndefined();
  });

  it('(1b) POST /assist/undo with no snapshot returns 409', async () => {
    const { orgId, flowId, token } = await seedScenario();

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
  });

  // ─── Case 2: Active snapshot, hashes match → undo works ─────────────────────

  it('(2a) GET /assist/undo with matching hash returns available:true + graphs', async () => {
    // preGraph = EMPTY (valid); postGraph = the draft Assist wrote (seeded directly
    // into FlowVersion, bypassing graph validation).
    const preGraph: typeof EMPTY_FLOW_GRAPH = EMPTY_FLOW_GRAPH;

    // postGraph represents the current draft after Assist's turn. Seeded directly
    // into the FlowVersion row so graph validation is not involved.
    const postGraph: typeof EMPTY_FLOW_GRAPH = {
      nodes: [
        { id: 'assist-n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http-request' } },
        { id: 'assist-n2', type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'webhook' } },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    // Seed the flow with postGraph as its current draft (simulates Assist having
    // already mutated the flow). seedOrgAndFlow sets the draft version data.
    const { orgId, flowId, token, fixture } = await seedScenario({ flowGraph: postGraph });

    const { messageId } = await seedConversationAndSnapshot({
      orgId,
      flowId,
      actorUserId: fixture.seedUserId,
      preGraph,
      postGraph,
    });

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const body = jsonBody<UndoAvailabilityBody>(res);
    expect(body.available).toBe(true);
    expect(body.messageId).toBe(messageId);
    // preGraph and currentGraph should both be present.
    expect(body.preGraph).toBeDefined();
    expect(body.currentGraph).toBeDefined();
  });

  it('(2b) POST /assist/undo with matching hash reverts draft; subsequent GET returns available:false', async () => {
    // preGraph = EMPTY (no nodes/edges) — valid graph, passes validateGraphStructure.
    // postGraph = one-node graph seeded directly into the FlowVersion (bypasses
    // service validation), representing what Assist wrote after its turn.
    const preGraph: typeof EMPTY_FLOW_GRAPH = EMPTY_FLOW_GRAPH;

    // postGraph is seeded directly into the FlowVersion row (bypassing the
    // FlowService validator), so it can contain custom node IDs. The hash of
    // this graph is stored in the snapshot, matching the current draft.
    const postGraph: typeof EMPTY_FLOW_GRAPH = {
      nodes: [{ id: 'assist-wrote-this', type: 'component', position: { x: 100, y: 0 }, data: { componentId: 'http-request' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    const { orgId, flowId, token, fixture } = await seedScenario({ flowGraph: postGraph });
    await seedConversationAndSnapshot({
      orgId,
      flowId,
      actorUserId: fixture.seedUserId,
      preGraph,
      postGraph,
    });

    // POST undo — should succeed. preGraph is EMPTY so passes validateGraphStructure.
    const undoRes = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);
    expect(undoRes.status).toBe(201);
    const undoBody = jsonBody<UndoResultBody>(undoRes);
    expect(undoBody.revertedGraph).toBeDefined();
    // The reverted graph should be the empty graph (no nodes).
    const revertedNodes = (undoBody.revertedGraph as typeof preGraph).nodes as Array<{ id: string }>;
    expect(revertedNodes.length).toBe(0);

    // After revert, GET undo should return available:false (snapshot was pruned).
    const afterRes = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);
    expect(afterRes.status).toBe(200);
    const afterBody = jsonBody<UndoAvailabilityBody>(afterRes);
    expect(afterBody.available).toBe(false);
  });

  // ─── Case 3: Snapshot exists but hash doesn't match → available:false + 409 ──

  it('(3a) GET /assist/undo with mismatched hash returns available:false', async () => {
    const preGraph: typeof EMPTY_FLOW_GRAPH = {
      nodes: [{ id: 'pre', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    // postGraph is different from what we actually seed on the flow (which is EMPTY_FLOW_GRAPH).
    // This simulates the user having made a manual edit after the Assist turn.
    const postGraphForSnapshot: typeof EMPTY_FLOW_GRAPH = {
      nodes: [
        { id: 'pre', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } },
        { id: 'assist-added', type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'webhook' } },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    // Seed the flow with EMPTY_FLOW_GRAPH as the current draft — deliberately
    // different from postGraphForSnapshot so the hash comparison fails.
    const { orgId, flowId, token, fixture } = await seedScenario({ flowGraph: EMPTY_FLOW_GRAPH });
    await seedConversationAndSnapshot({
      orgId,
      flowId,
      actorUserId: fixture.seedUserId,
      preGraph,
      postGraph: postGraphForSnapshot,
    });

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const body = jsonBody<UndoAvailabilityBody>(res);
    expect(body.available).toBe(false);
  });

  it('(3b) POST /assist/undo with mismatched hash returns 409', async () => {
    const preGraph: typeof EMPTY_FLOW_GRAPH = {
      nodes: [{ id: 'pre2', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    const postGraphForSnapshot: typeof EMPTY_FLOW_GRAPH = {
      nodes: [
        { id: 'pre2', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } },
        { id: 'assist-node', type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'slack' } },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    // Seed flow with a graph that differs from postGraphForSnapshot.
    const { orgId, flowId, token, fixture } = await seedScenario({ flowGraph: EMPTY_FLOW_GRAPH });
    await seedConversationAndSnapshot({
      orgId,
      flowId,
      actorUserId: fixture.seedUserId,
      preGraph,
      postGraph: postGraphForSnapshot,
    });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(409);
  });

  // ─── Case 4: Org isolation — user in org B cannot touch org A's snapshot ─────

  it('(4) Org isolation: actor in org B cannot undo/view org A snapshot', async () => {
    // postGraph for org A — seeded directly into FlowVersion (bypasses validation).
    const postGraph: typeof EMPTY_FLOW_GRAPH = {
      nodes: [{ id: 'orgA-node', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'webhook' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as typeof EMPTY_FLOW_GRAPH;

    // preGraph = EMPTY (valid, passes validateGraphStructure if undo is attempted).
    const preGraph: typeof EMPTY_FLOW_GRAPH = EMPTY_FLOW_GRAPH;

    // Seed org A with a flow + snapshot.
    const orgA = await seedScenario({ flowGraph: postGraph });
    await seedConversationAndSnapshot({
      orgId: orgA.orgId,
      flowId: orgA.flowId,
      actorUserId: orgA.fixture.seedUserId,
      preGraph,
      postGraph,
    });

    // Seed org B — actor from this org tries to call org A's route.
    const orgB = await seedScenario();

    // Actor from org B tries to GET org A's undo route.
    const getRes = await request(httpServer(app))
      .get(`/organizations/${orgA.orgId}/flows/${orgA.flowId}/assist/undo`)
      .set('Authorization', `Bearer ${orgB.token}`);
    // The PermissionsRESTGuard evaluates the token's userPermissions for orgA —
    // org B's actor has no grant in org A, so this must be 403.
    expect([403, 404]).toContain(getRes.status);

    // Actor from org B tries to POST org A's undo route.
    const postRes = await request(httpServer(app))
      .post(`/organizations/${orgA.orgId}/flows/${orgA.flowId}/assist/undo`)
      .set('Authorization', `Bearer ${orgB.token}`);
    expect([403, 404]).toContain(postRes.status);

    // Verify org A's snapshot was NOT touched — GET with org A token still works.
    const orgAGetRes = await request(httpServer(app))
      .get(`/organizations/${orgA.orgId}/flows/${orgA.flowId}/assist/undo`)
      .set('Authorization', `Bearer ${orgA.token}`);
    expect(orgAGetRes.status).toBe(200);
    const orgABody = jsonBody<UndoAvailabilityBody>(orgAGetRes);
    expect(orgABody.available).toBe(true);
  });

  // ─── Case 5: RBAC — user without FLOW_EDIT gets 403 ─────────────────────────

  it('(5) User without FLOW_EDIT gets 403 on GET and POST /assist/undo', async () => {
    const { orgId, flowId, fixture } = await seedScenario();

    // Bootstrap a viewer with only FLOW_READ (no FLOW_EDIT).
    const viewer = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
    seededUsers.push(viewer);

    const getRes = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${viewer.accessToken}`);
    expect(getRes.status).toBe(403);

    const postRes = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/undo`).set('Authorization', `Bearer ${viewer.accessToken}`);
    expect(postRes.status).toBe(403);

    // Suppress unused-variable warning: fixture is part of the destructured
    // SeededFixture and its org was already pushed to seededOrgs above.
    void fixture;
  });
});
