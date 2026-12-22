/**
 * E2E (real Postgres svc_test): O2 + O3.
 *
 * Test 1 — add_trigger(generic.webhook_trigger):
 *   The assist end-of-turn persist path calls FlowService.updateData, which
 *   invokes TriggerSyncService.rebuildForFlow inside the same transaction.
 *   After the turn, a `triggers` row must exist for the new webhook vertex.
 *
 * Test 2 — publish_flow → confirm → publishedVersionId advances:
 *   The LLM emits publish_flow (consequence:'confirm'); the service suspends and
 *   emits SSE event "confirmation-required". On the follow-up formSubmission turn
 *   the handler flushes the working flow (updateData) then calls FlowService.publish.
 *   After the turn, flow.publishedVersionId must be non-null and have advanced past
 *   the originally-seeded version (the flush mints a new draft, which publish then
 *   promotes — so it never equals the pre-call version).
 *
 * PUBLISHABLE_TRIGGER_ID selection (Step-1 probe result):
 *   generic.manual_trigger has [] inputs — no required non-secret fields.
 *   generic.webhook_trigger has readOnly outputs only — also no required inputs.
 *   We use generic.manual_trigger for the publishable graph because it needs
 *   no TriggerSyncService/Vault interaction (no webhook secrets to write), which
 *   keeps Test 2 isolated to the publish path only.
 *
 * Anthropic is replaced by FakeAnthropic; VaultClient + AssistConfigService mocked.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Flow, PermissionENUM, RoleENUM, Trigger } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { FakeAnthropic, toolUse, textDelta, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

// Step-1 probe result:
//   generic.manual_trigger → [] (no inputs, input-free, publishable)
//   generic.webhook_trigger → [endpoint(ro), apiKey(ro), samplePayload, requireSignature, curlExample(ro), pollingCurlExample(ro)]
//   → only readOnly fields; no required non-secret inputs.
//   PUBLISHABLE_TRIGGER_ID = 'generic.manual_trigger' (zero inputs; cleanest for the publish test)
const WEBHOOK_ID = 'generic.webhook_trigger';
const PUBLISHABLE_TRIGGER_ID = 'generic.manual_trigger';

const EMPTY_GRAPH: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

const PUBLISHABLE_GRAPH: FlowGraph = {
  nodes: [
    {
      id: 'trg-pub-1',
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: PUBLISHABLE_TRIGGER_ID },
    },
  ],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

describe('Assist publish + trigger tools (e2e)', () => {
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
        // Trigger rows reference Flow + SecretRef; delete before deleteSeededOrg
        // which drops flows + secret_refs (order matters for FK integrity).
        await ds.getRepository(Trigger).delete({ organizationId: orgId });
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

  // ─── Test 1: add_trigger → end-of-turn persist → Trigger row provisioned ────

  describe('add_trigger → TriggerSyncService → triggers row', () => {
    it('after add_trigger(generic.webhook_trigger), a Trigger row exists for the new vertex', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_GRAPH });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // LLM emits add_trigger with generic.webhook_trigger; tool appends a node
      // to workingFlowData. At end-of-turn, persistWorkingFlow calls
      // FlowService.updateData → TriggerSyncService.rebuildForFlow which
      // inserts a Trigger row for the new webhook vertex.
      anthropic.enqueue([toolUse('toolu_addtrigger_01', 'add_trigger', { componentId: WEBHOOK_ID }), stop()], [textDelta('Added a webhook trigger.'), stop(80, 8)]);

      const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'make this a webhook flow' });

      expect(turn.status).toBe(201);
      expect(turn.text).toContain('event: done');

      // Primary assertion: TriggerSyncService must have provisioned a row.
      const rows = await ds.getRepository(Trigger).find({ where: { flowId, organizationId: orgId } });
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows[0].flowId).toBe(flowId);
      expect(rows[0].organizationId).toBe(orgId);
    });
  });

  // ─── Test 2: publish_flow → confirm → publishedVersionId advances ────────────

  describe('publish_flow → confirm → publishedVersionId advances to draft', () => {
    it('after confirming publish_flow, flow.publishedVersionId equals the pre-call draftVersionId', async () => {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: PUBLISHABLE_GRAPH });
      const orgId = fixture.org.organizationId;
      const flowId = fixture.flow.flowId;
      seededOrgs.push(orgId);

      const actor = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_PUBLISH, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
      seededUsers.push(actor);

      // Capture the seeded publishedVersionId before the publish call.
      // seedOrgAndFlow sets publishedVersionId = draftVersionId = v1.
      // publish_flow handler calls updateData (mints a new draft v2) then
      // publish (promotes v2). So after the call, publishedVersionId = v2 ≠ v1.
      const flowBefore = await ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId: orgId } });
      const originalPublishedId = flowBefore.publishedVersionId;
      expect(originalPublishedId).toBeTruthy();

      // Turn 1: LLM emits publish_flow (consequence:'confirm') → service suspends
      // and emits SSE event "confirmation-required".
      anthropic.enqueue([toolUse('toolu_publish_01', 'publish_flow', {}), stop(60, 5)]);

      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${actor.accessToken}`).send({ text: 'publish it' });

      expect(turn1.status).toBe(201);
      expect(turn1.text).toContain('event: confirmation-required');

      // Turn 2: formSubmission with confirmed:true → handler calls
      // FlowService.publish; publishedVersionId advances.
      anthropic.enqueue([textDelta('Published.'), stop(30, 5)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${actor.accessToken}`)
        .send({
          formSubmission: {
            callId: 'toolu_publish_01',
            values: { __confirmation: true, confirmed: true },
          },
        });

      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // What actually happens in this turn (FU-8 fixed):
      //   1. publish_flow handler: updateData(workingFlowData) → mints v2;
      //      publish() reads flow.draftVersionId (v2) → sets publishedVersionId = v2.
      //   2. The confirm-resume persist (assist.service.ts) is GATED on
      //      MUTATION_TOOL_NAMES, which deliberately EXCLUDES publish_flow — so it
      //      does NOT fire here (publish does not mutate the graph).
      //   3. LLM follow-up stream runs (textDelta + stop).
      //   4. End-of-turn persistWorkingFlow is now CONTENT-AWARE (FU-8): the
      //      working graph is byte-identical to what publish_flow flushed (v2), so
      //      it SKIPS updateData — no v3 minted, no spurious FLOW_MUTATED.
      //
      // Result: publishedVersionId === draftVersionId === v2. FU-8 restores the
      // draft/published PARITY that the normal publish button already had, so the
      // version-id-based "unpublished changes" indicator no longer false-positives
      // right after an Assist publish.
      const flowAfter = await ds.getRepository(Flow).findOneOrFail({ where: { flowId, organizationId: orgId } });
      // The flow WAS published (advanced past the seeded original v1).
      expect(flowAfter.publishedVersionId).toBeTruthy();
      expect(flowAfter.publishedVersionId).not.toBe(originalPublishedId);
      // FU-8: draft and published are at parity (no one-version drift, no false
      // "unpublished changes" indicator).
      expect(flowAfter.draftVersionId).toBe(flowAfter.publishedVersionId);
    });
  });
});
