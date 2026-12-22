/**
 * E2E (real Postgres svc_test): check_flow_readiness tool.
 *
 * Three cases against real Postgres + real runner manifests (no manifest mocking):
 *
 * Case 1 — Empty flow → NOT ready, NO_TRIGGER:
 *   Dispatch check_flow_readiness on a freshly-created empty flow.
 *   Assert result.ready === false and result.issues contains
 *   { bucket: 'runnability', code: 'NO_TRIGGER' }.
 *
 * Case 2 — Webhook + logger, runnability transition (NO required non-HANDLE
 *   inputs on core.logger):
 *   core.logger has ONE required input: `data`, but that input is
 *   InputTypeENUM.HANDLE (wired-from-upstream). The flow validator's
 *   validateCompleteness() skips HANDLE inputs entirely (flowGraph.validator.ts
 *   line ~483: `if (input.type === InputTypeENUM.HANDLE) continue`). The only
 *   other logger inputs (`level`, `message`) are required: false. Therefore
 *   core.logger has NO reliably-required non-HANDLE inputs that collectReadiness
 *   would flag as MISSING_REQUIRED_INPUT. We take the RUNNABILITY TRANSITION
 *   branch: with a webhook trigger present, result.issues must have NO entry
 *   with code === 'NO_TRIGGER'.
 *
 * Case 3 — Fully configured → ready:
 *   Webhook trigger + core.logger (no required non-HANDLE inputs to fill in)
 *   → result.ready === true, result.setupNeeded is empty, result.issues is empty.
 *
 * Component IDs used:
 *   - generic.webhook_trigger  (trigger; satisfies NO_TRIGGER runnability check)
 *   - core.logger              (no required SECRET/CONNECTOR inputs; only required
 *                               input is HANDLE-typed `data`, skipped by validator)
 *
 * Bootstrap mirrors assist-generate-flow.e2e-spec.ts exactly:
 *   - Same AppModule, VaultClient + AssistConfigService mocks, FakeAnthropic seam.
 *   - Same seedOrgAndFlow + bootstrapTestUser helpers.
 *   - Tool result extracted from the SSE response body (event: tool-result line).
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
import type { ReadinessReport } from '../src/assist/tools/mutation/readiness-report.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

const WEBHOOK_ID = 'generic.webhook_trigger';
const LOGGER_ID = 'core.logger';

/**
 * Parse the ReadinessReport from an SSE response body.
 *
 * The SSE wire format (from AssistStreamService.createSseSink) is:
 *   event: tool-result\n
 *   data: {"type":"tool-result","messageId":"...","callId":"...","result":{...}}\n\n
 *
 * We scan the text body for a `data:` line that follows a `event: tool-result`
 * line and return the parsed `result` field.
 */
function extractToolResult(sseText: string): ReadinessReport | null {
  const lines = sseText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === 'event: tool-result') {
      // The next non-empty line should be the data line.
      for (let j = i + 1; j < lines.length; j++) {
        const dataLine = lines[j].trim();
        if (dataLine.startsWith('data: ')) {
          const payload = JSON.parse(dataLine.slice('data: '.length)) as {
            type: string;
            result: ReadinessReport;
          };
          return payload.result;
        }
        if (dataLine !== '') break; // unexpected non-data line
      }
    }
  }
  return null;
}

describe('Assist check_flow_readiness tool (e2e)', () => {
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
  async function _getDraftGraph(flowId: string, organizationId: string): Promise<FlowGraph> {
    const flow = await ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId } });
    const draftId = flow.draftVersionId;
    if (!draftId) throw new Error(`Flow ${flowId} has no draftVersionId`);
    const version = await ds.getRepository(FlowVersion).findOneOrFail({ where: { flowVersionId: draftId } });
    return version.data;
  }

  // ─── Case 1: Empty flow → not ready, NO_TRIGGER ─────────────────────────────

  describe('check_flow_readiness — empty flow', () => {
    it('returns ready=false with a runnability NO_TRIGGER issue', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // The LLM emits check_flow_readiness (no args — inputSchema is {}).
      anthropic.enqueue([toolUse('toolu_readiness_01', 'check_flow_readiness', {}), stop()], [textDelta('The flow is not ready: no trigger is configured.'), stop(80, 12)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'is this flow ready to run?' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      const result = extractToolResult(turn.text);
      expect(result).not.toBeNull();
      expect(result!.ready).toBe(false);
      expect(result!.issues.some((i) => i.bucket === 'runnability' && i.code === 'NO_TRIGGER')).toBe(true);
    });
  });

  // ─── Case 2: Webhook + logger → runnability transition (NO_TRIGGER gone) ────
  //
  // Branch taken: RUNNABILITY TRANSITION.
  // core.logger's only required input is `data`, which is InputTypeENUM.HANDLE
  // (an upstream-wired connection slot). The flow validator's validateCompleteness
  // skips all HANDLE inputs unconditionally (flowGraph.validator.ts ~line 483:
  // `if (input.type === InputTypeENUM.HANDLE) continue`). The other logger inputs
  // (`level`, `message`) are required: false. Therefore core.logger has NO
  // non-HANDLE required field that collectReadiness() would flag, and
  // buildSetupChecklist finds no missing secrets or connectors. With a webhook
  // trigger present, the only structural issue (NO_TRIGGER) is absent from issues.

  describe('check_flow_readiness — webhook trigger + logger', () => {
    it('has no NO_TRIGGER issue when a webhook trigger is present (runnability transition)', async () => {
      // Seed a flow that already has both nodes. Mirrors Case 2 of the
      // generate_flow e2e: construct the nonEmptyGraph directly so we don't need
      // a second LLM round-trip for node generation.
      // All nodes must have type: 'component' (COMPONENT_NODE_TYPE) — the
      // xyflow node type for all kineticflux nodes. The trigger vs. action
      // distinction lives in componentId, not in node.type.
      const twoNodeGraph: FlowGraph = {
        nodes: [
          {
            id: 'webhook-vertex',
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: WEBHOOK_ID },
          },
          {
            id: 'logger-vertex',
            type: 'component',
            position: { x: 300, y: 0 },
            data: { componentId: LOGGER_ID },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };

      const fixture = await seedOrgAndFlow(ds, { flowGraph: twoNodeGraph });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
      seededUsers.push(actor);

      anthropic.enqueue([toolUse('toolu_readiness_02', 'check_flow_readiness', {}), stop()], [textDelta('The trigger is in place; no trigger issue found.'), stop(80, 12)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'check if the flow is ready' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      const result = extractToolResult(turn.text);
      expect(result).not.toBeNull();
      // The NO_TRIGGER runnability issue must be gone now that a webhook trigger
      // is present in the graph.
      expect(result!.issues.every((i) => i.code !== 'NO_TRIGGER')).toBe(true);
    });
  });

  // ─── Case 3: Fully configured → ready ───────────────────────────────────────
  //
  // core.logger has no required non-HANDLE inputs and no connector/secret
  // requirements (setupChecklist is empty). The webhook trigger satisfies the
  // runnability check. Result: ready=true, setupNeeded=[], issues=[].

  describe('check_flow_readiness — fully configured flow', () => {
    it('returns ready=true with empty setupNeeded and issues', async () => {
      // Re-use the same two-node graph as case 2 — no required non-HANDLE inputs
      // need to be set for core.logger (level and message both have defaults),
      // so this graph is already "fully configured" per the readiness contract.
      // All nodes use type: 'component' (COMPONENT_NODE_TYPE).
      const twoNodeGraph: FlowGraph = {
        nodes: [
          {
            id: 'webhook-vertex',
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: WEBHOOK_ID },
          },
          {
            id: 'logger-vertex',
            type: 'component',
            position: { x: 300, y: 0 },
            data: { componentId: LOGGER_ID },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };

      const fixture = await seedOrgAndFlow(ds, { flowGraph: twoNodeGraph });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
      seededUsers.push(actor);

      anthropic.enqueue([toolUse('toolu_readiness_03', 'check_flow_readiness', {}), stop()], [textDelta('The flow is fully configured and ready to run.'), stop(80, 12)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'is the flow ready to run?' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      const result = extractToolResult(turn.text);
      expect(result).not.toBeNull();
      expect(result!.ready).toBe(true);
      expect(result!.setupNeeded).toHaveLength(0);
      expect(result!.issues).toHaveLength(0);
    });
  });
});
