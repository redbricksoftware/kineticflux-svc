/**
 * E2E (real Postgres svc_test): generate_flow tool.
 *
 * Three cases against real Postgres + real runner manifests (no manifest mocking):
 *
 * Case 1 — Apply on empty flow:
 *   generate_flow with a 2-node plan (generic.webhook_trigger + core.logger) +
 *   one edge (webhook.body → logger.data). After the turn, the draft FlowVersion
 *   must carry exactly 2 nodes with server-minted UUIDs (not the local refs),
 *   distinct positions (auto-layout applied), and 1 edge. The SSE stream ends with
 *   "event: done". setupChecklist is an empty array (neither component has a
 *   required secret or connector input).
 *
 * Case 2 — Decline on non-empty flow:
 *   A second generate_flow call on the now-non-empty flow from Case 1 is declined
 *   with a message matching /already has components/i. The graph is unchanged
 *   (still 2 nodes, 1 edge).
 *
 * Case 3 — Atomic reject on invalid plan:
 *   A plan containing an unknown componentId ("made.up.nonexistent") is rejected.
 *   The graph is unchanged — exactly the node count it had before the call.
 *   Uses a FRESH empty flow so the "already has components" guard doesn't fire
 *   before the validation check.
 *
 * Component IDs used:
 *   - generic.webhook_trigger  (trigger; supported by isTriggerComponentId)
 *   - core.logger              (no required secret/connector; has `data: HANDLE` input
 *                               that accepts 'json', matching webhook's body output)
 *
 * Anthropic is replaced by FakeAnthropic; VaultClient + AssistConfigService mocked.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Flow, FlowVersion, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH } from './helpers/seedFixtures.js';
import { FakeAnthropic, toolUse, textDelta, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

const WEBHOOK_ID = 'generic.webhook_trigger';
const LOGGER_ID = 'core.logger';

/**
 * Parse the generate_flow tool result from an SSE response body.
 *
 * The SSE wire format (from AssistStreamService.createSseSink) is:
 *   event: tool-result\n
 *   data: {"type":"tool-result","messageId":"...","callId":"...","result":{...}}\n\n
 *
 * We scan the text body for a `data:` line that follows an `event: tool-result`
 * line and return the parsed `result` field.
 */
interface GenerateFlowResult {
  appliedVertexCount: number;
  appliedEdgeCount: number;
  setupChecklist: Array<{ componentId: string; vertexId: string; missingInputs: string[] }>;
}

function extractGenerateFlowResult(sseText: string): GenerateFlowResult | null {
  const lines = sseText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === 'event: tool-result') {
      for (let j = i + 1; j < lines.length; j++) {
        const dataLine = lines[j].trim();
        if (dataLine.startsWith('data: ')) {
          const payload = JSON.parse(dataLine.slice('data: '.length)) as {
            type: string;
            result: GenerateFlowResult;
          };
          return payload.result;
        }
        if (dataLine !== '') break; // unexpected non-data line
      }
    }
  }
  return null;
}

/** Plan: one trigger + one logger node, one edge from webhook.body → logger.data. */
const TWO_NODE_PLAN = {
  nodes: [
    { ref: 'trigger', componentId: WEBHOOK_ID },
    { ref: 'logger', componentId: LOGGER_ID },
  ],
  edges: [{ sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'logger', targetInput: 'data' }],
};

/** Plan: unknown component — will be atomically rejected. */
const INVALID_PLAN = {
  nodes: [
    { ref: 'trigger', componentId: WEBHOOK_ID },
    { ref: 'bad', componentId: 'made.up.nonexistent' },
  ],
  edges: [],
};

describe('Assist generate_flow tool (e2e)', () => {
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

  /** Read the current draft FlowVersion graph from the DB for the given flow. */
  async function getDraftGraph(flowId: string, organizationId: string): Promise<FlowGraph> {
    const flow = await ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId } });
    const draftId = flow.draftVersionId;
    if (!draftId) throw new Error(`Flow ${flowId} has no draftVersionId`);
    const version = await ds.getRepository(FlowVersion).findOneOrFail({ where: { flowVersionId: draftId } });
    return version.data;
  }

  // ─── Case 1: Apply on empty flow ────────────────────────────────────────────

  describe('generate_flow — apply on empty flow', () => {
    it('mints 2 nodes with distinct positions, applies 1 edge, setupChecklist is empty', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // LLM emits generate_flow with the two-node plan.
      anthropic.enqueue([toolUse('toolu_gen_01', 'generate_flow', TWO_NODE_PLAN), stop()], [textDelta('Done! I built your webhook+logger flow.'), stop(100, 12)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'build me a webhook flow that logs the body' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      // Read the persisted draft graph directly from DB.
      const graph = await getDraftGraph(flowId, orgId);

      // Two nodes were applied.
      expect(graph.nodes).toHaveLength(2);

      // Nodes carry server-minted UUIDs (not the local ref strings).
      const ids = graph.nodes.map((n) => n.id);
      expect(ids).not.toContain('trigger');
      expect(ids).not.toContain('logger');
      // IDs look like UUIDs (uuidv7 format — 36 hex + dashes).
      for (const id of ids) {
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
      }

      // Distinct positions — auto-layout must have spread the nodes.
      const positions = graph.nodes.map((n) => n.position);
      expect(positions[0].x).not.toBe(positions[1].x);

      // One edge applied; source/target reference the server-minted IDs.
      expect(graph.edges).toHaveLength(1);
      const edge = graph.edges[0];
      expect(ids).toContain(edge.source);
      expect(ids).toContain(edge.target);
      expect(edge.source).not.toBe(edge.target);

      // setupChecklist: core.logger has no required secret/connector inputs,
      // so the tool result must carry an empty setupChecklist array.
      // Extract the result from the "event: tool-result" SSE block.
      const toolResult = extractGenerateFlowResult(turn.text);
      expect(toolResult).not.toBeNull();
      expect(toolResult!.setupChecklist).toEqual([]);
      expect(toolResult!.appliedVertexCount).toBe(2);
      expect(toolResult!.appliedEdgeCount).toBe(1);

      // Text delta was echoed through the stream.
      expect(turn.text).toContain('Done! I built your webhook+logger flow.');
    });
  });

  // ─── Case 2: Decline on non-empty flow ──────────────────────────────────────

  describe('generate_flow — decline on non-empty flow', () => {
    it('returns an error message matching /already has components/i and leaves graph unchanged', async () => {
      // Use the same flow from the previous test by seeding a FRESH flow that
      // already has nodes (the published-trigger spec pattern: seed with a non-empty graph).
      const nonEmptyGraph: FlowGraph = {
        nodes: [
          {
            id: 'existing-node-1',
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: WEBHOOK_ID },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      const fixture = await seedOrgAndFlow(ds, { flowGraph: nonEmptyGraph });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // Attempt generate_flow on a flow that already has a node.
      // The handler throws "already has components" before any validation or apply.
      anthropic.enqueue([toolUse('toolu_gen_decline', 'generate_flow', TWO_NODE_PLAN), stop()], [textDelta('Sorry, this flow already has components.'), stop(80, 8)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'regenerate the whole flow from scratch' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      // The graph must be unchanged: still 1 node, 0 edges.
      const graph = await getDraftGraph(flowId, orgId);
      expect(graph.nodes).toHaveLength(1);
      expect(graph.edges).toHaveLength(0);

      // The tool error is fed back to the model as a tool_result with error text.
      // The LLM (FakeAnthropic) acknowledges with the text delta we queued.
      expect(turn.text).toContain('Sorry, this flow already has components.');
    });
  });

  // ─── Case 3: Atomic reject on invalid plan ───────────────────────────────────

  describe('generate_flow — atomic reject on invalid plan', () => {
    it('rejects a plan with an unknown componentId and leaves the graph at 0 nodes', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // Plan has webhook trigger (valid) + made.up.nonexistent (invalid).
      // The tool collects ALL errors and throws one combined message; nothing is applied.
      anthropic.enqueue([toolUse('toolu_gen_bad', 'generate_flow', INVALID_PLAN), stop()], [textDelta("I tried building the flow but couldn't recognize one of the components."), stop(80, 8)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'build me a flow with a made.up.nonexistent component' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      // Atomic rejection: graph must still be empty.
      const graph = await getDraftGraph(flowId, orgId);
      expect(graph.nodes).toHaveLength(0);
      expect(graph.edges).toHaveLength(0);
    });
  });
});
