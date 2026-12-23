import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { FlowRun, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConversation } from '../src/assist/entities/assist-conversation.entity.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures.js';
import { FakeAnthropic, textDelta, toolUse, stop } from './helpers/anthropic-mock.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';

/** SSE `form-prompt` event data payload (subset asserted by this suite). */
interface FormPromptData {
  callId: string;
  messageId: string;
}

/** POST /assist/secrets/from-form response. */
interface FromFormResult {
  variableName: string;
}

/**
 * End-to-end coverage for the flow-level Assist surface. Drives Anthropic
 * through a fake (so streams are deterministic) and uses real Postgres + the
 * full NestJS request pipeline. The Vault client is mocked because writing to
 * a real Vault instance is out of scope for this suite.
 *
 * Adapter notes:
 *  - The plan referenced `seedOrgUserFlow` / `login` helpers that don't exist
 *    in this project. Composed equivalents inline using `seedOrgAndFlow` +
 *    `bootstrapTestUser` (which already exist and are used by the rest of the
 *    e2e suite).
 *  - Cross-org tests now hit GET /conversation and POST /reset directly since
 *    both methods call flowsService.getById at entry and 404 on org mismatch.
 */
describe('Assist (e2e) — flow level', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let anthropic: FakeAnthropic;
  let assistService: AssistService;
  /** What was written to the Vault, by path. */
  const vault = new Map<string, string>();

  // Per-test seeds tracked so afterAll can teardown.
  const seededOrgs: string[] = [];
  const seededUsers: BootstrappedUser[] = [];

  async function seedScenario(opts: { withViewer?: boolean } = {}): Promise<{
    orgId: string;
    flowId: string;
    token: string;
    viewerToken?: string;
    fixture: SeededFixture;
  }> {
    const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    seededOrgs.push(fixture.org.organizationId);
    const editor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    seededUsers.push(editor);
    let viewerToken: string | undefined;
    if (opts.withViewer) {
      const viewer = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
      seededUsers.push(viewer);
      viewerToken = viewer.accessToken;
    }
    return {
      orgId: fixture.org.organizationId,
      flowId: fixture.flow.flowId,
      token: editor.accessToken,
      viewerToken,
      fixture,
    };
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn((path: string, value: string) => Promise.resolve(void vault.set(path, value))),
        read: jest.fn((path: string) => Promise.resolve(vault.get(path) ?? 'value')),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      // Bypass AssistConfigService — production resolution requires an
      // AssistPlatformConfig row + Vault key (covered by the assist-config
      // e2e suite). This suite only verifies the dispatch loop and SSE wiring.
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
    // Delete orgs (and their flow_versions) BEFORE bootstrap users — flow_versions
    // reference users via createdByUserId with no ON DELETE behavior.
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
        // best-effort cleanup
      }
    }
    await app.close();
  });

  beforeEach(() => {
    anthropic.reset();
  });

  it('greet succeeds, second greet returns 409, after reset greet succeeds again', async () => {
    const { orgId, flowId, token } = await seedScenario();

    let res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/greet`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(201);

    res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/greet`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(409);

    res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/reset`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(201);

    res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/greet`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(201);
  });

  it('messages SSE: simple text turn produces text-delta + usage + done events', async () => {
    const { orgId, flowId, token } = await seedScenario();
    anthropic.enqueue([textDelta('Hello world'), stop(100, 5)]);

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'hi' });

    // NestJS @Post returns 201 by default; messages SSE controller doesn't
    // override it (the SSE channel is the actual payload).
    expect(res.status).toBe(201);
    expect(res.text).toContain('event: text-delta');
    expect(res.text).toContain('event: usage');
    expect(res.text).toContain('event: done');
  });

  it('form-prompt round-trip: secret stays out of LLM context', async () => {
    const { orgId, flowId, token } = await seedScenario();

    // 1st turn — LLM emits request_user_input asking for an apiKey secret.
    anthropic.enqueue([
      toolUse('tu-1', 'request_user_input', {
        fields: [{ name: 'apiKey', label: 'API Key', kind: 'secret', required: true }],
      }),
      stop(),
    ]);
    let res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'connect to slack' });
    expect(res.status).toBe(201);
    // Robust SSE parse: scan event-blocks separated by `\n\n` rather than a
    // brittle whole-stream regex.
    const formPromptEvent = res.text
      .split('\n\n')
      .map((blk) => blk.trim())
      .find((blk) => blk.startsWith('event: form-prompt'));
    expect(formPromptEvent).toBeDefined();
    const dataLine = formPromptEvent!.split('\n').find((l) => l.startsWith('data: '))!;
    const formPrompt = JSON.parse(dataLine.slice('data: '.length)) as FormPromptData;
    const callId = formPrompt.callId;
    const messageId = formPrompt.messageId;
    expect(callId).toMatch(/^[0-9a-f-]{36}$/);

    // 2nd hop — frontend POSTs raw secret to /secrets/from-form.
    // It looks like no known token, so that no scrubber hides it by its form.
    const rawSecret = 'plain words that must not reach the model';
    res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`).set('Authorization', `Bearer ${token}`).send({
      messageId,
      callId,
      fieldName: 'apiKey',
      secretValue: rawSecret,
      displayName: 'slack',
    });
    expect(res.status).toBe(201);
    const variableName = jsonBody<FromFormResult>(res).variableName;
    expect(variableName).toMatch(/^KF_VAR_/);
    expect([...vault.values()]).toContain(rawSecret);

    anthropic.enqueue([textDelta('Got it'), stop()]);

    // 3rd turn — submit form with variableName replacing the secret.
    res = await request(httpServer(app))
      .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        formSubmission: { callId, values: { apiKey: { variableName } } },
      });
    expect(res.status).toBe(201);

    // A failure is answered with 201 too, and then the model may not have been asked at all.
    expect(res.text).toContain('event: done');
    expect(res.text).not.toContain('event: error');
    const allLlmCalls = anthropic.messages.stream.mock.calls.map(([body]) => body);
    expect(allLlmCalls).toHaveLength(2);
    const { messages } = allLlmCalls[1] as { messages: Array<{ content: Array<{ type: string }> }> };
    expect(JSON.stringify(messages.at(-1)!.content.filter((b) => b.type === 'tool_result'))).toContain(variableName);

    // Critical assertion: the raw secret value must NEVER appear in any payload
    // sent to the Anthropic SDK in either turn.
    expect(JSON.stringify(allLlmCalls)).not.toContain(rawSecret);
  });

  it('cross-org → 404 (greet against a flow that lives in another org)', async () => {
    const a = await seedScenario();
    const b = await seedScenario();

    // Actor in org A targets a flow that belongs to org B. greet flows through
    // flowsService.getById which throws NotFoundException for cross-org access.
    const res = await request(httpServer(app)).post(`/organizations/${a.orgId}/flows/${b.flowId}/assist/greet`).set('Authorization', `Bearer ${a.token}`);
    expect(res.status).toBe(404);
  });

  it('cross-org → 404 (GET /conversation against a flow that lives in another org)', async () => {
    const a = await seedScenario();
    const b = await seedScenario();

    const res = await request(httpServer(app)).get(`/organizations/${a.orgId}/flows/${b.flowId}/assist/conversation`).set('Authorization', `Bearer ${a.token}`);
    expect(res.status).toBe(404);
  });

  it('cross-org → 404 (POST /reset against a flow that lives in another org)', async () => {
    const a = await seedScenario();
    const b = await seedScenario();

    const res = await request(httpServer(app)).post(`/organizations/${a.orgId}/flows/${b.flowId}/assist/reset`).set('Authorization', `Bearer ${a.token}`);
    expect(res.status).toBe(404);
  });

  it('viewer (no FLOW_EDIT) → 403', async () => {
    const { orgId, flowId, viewerToken } = await seedScenario({ withViewer: true });
    expect(viewerToken).toBeDefined();

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/greet`).set('Authorization', `Bearer ${viewerToken!}`);
    expect(res.status).toBe(403);
  });

  // ─── Regression: confirmation flow accepts Anthropic tool_use callIds ─────────
  //
  // Before shared-dto v0.0.124, SubmitAssistFormDTO.callId was @IsUUID(),
  // which 400-rejected confirmation resumes because Anthropic's tool_use ids
  // look like "toolu_01ABCdef0123" — not UUIDs. These tests exercise the
  // full flow THROUGH the global ValidationPipe (per-unit tests that call
  // AssistService.sendUserMessage directly bypass it and therefore missed
  // the regression).

  describe('confirmation flow — tool_use callId accepted by ValidationPipe', () => {
    /** Seed a scenario with FLOW_EDIT + FLOW_READ + FLOW_EXECUTE for the actor. */
    async function seedWithExecute(): Promise<{
      orgId: string;
      flowId: string;
      token: string;
    }> {
      const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
      seededOrgs.push(fixture.org.organizationId);
      const actor = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EXECUTE], RoleENUM.ADMIN);
      seededUsers.push(actor);
      return {
        orgId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        token: actor.accessToken,
      };
    }

    it('(a-confirmed) tool_use callId passes ValidationPipe, confirmation accepted, tool invoked and run created', async () => {
      const { orgId, flowId, token } = await seedWithExecute();

      // Anthropic tool_use ids look like this — NOT a UUID.
      const toolUseId = 'toolu_01ABCdef0123_regression';

      // Turn 1: LLM emits run_flow{mode:'prod'} → consequential → suspend.
      anthropic.enqueue([toolUse(toolUseId, 'run_flow', { mode: 'prod' }), stop(100, 5)]);
      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'run the flow in prod' });
      expect(turn1.status).toBe(201);

      // Assert SSE contains a confirmation-required block with the tool_use callId.
      const confBlock = turn1.text
        .split('\n\n')
        .map((blk: string) => blk.trim())
        .find((blk: string) => blk.startsWith('event: confirmation-required'));
      expect(confBlock).toBeDefined();
      const confDataLine = confBlock!.split('\n').find((l: string) => l.startsWith('data: '))!;
      const confData = JSON.parse(confDataLine.slice('data: '.length)) as { callId: string };
      expect(confData.callId).toBe(toolUseId); // must be the Anthropic-style id

      // Turn 2: resume with confirmed:true using the Anthropic tool_use id.
      // The LLM is called again after the tool executes — enqueue the follow-up.
      anthropic.enqueue([textDelta('Done! The production run has been queued.'), stop(50, 10)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: toolUseId, values: { __confirmation: true, confirmed: true } },
        });

      // Must NOT be a 400 validation error (the pre-v0.0.124 regression).
      expect(turn2.status).not.toBe(400);
      // Must be 201 (normal SSE turn response).
      expect(turn2.status).toBe(201);
      expect(turn2.text).toContain('event: done');

      // Belt-and-suspenders: confirm that a FlowRun row was actually created for
      // this org (the tool executed, not just accepted the callId).
      const runRepo = ds.getRepository(FlowRun);
      const runs = await runRepo.find({ where: { organizationId: orgId, flowId } });
      expect(runs.length).toBeGreaterThan(0);

      // Cleanup FlowRun rows for this org so deleteSeededOrg can drop the org.
      await runRepo.delete({ organizationId: orgId });
    });

    it('(a-declined) tool_use callId passes ValidationPipe, confirmation declined, tool NOT invoked', async () => {
      const { orgId, flowId, token } = await seedWithExecute();

      const toolUseId = 'toolu_declinetest_01';

      // Turn 1: LLM emits run_flow{mode:'prod'} → suspend.
      anthropic.enqueue([toolUse(toolUseId, 'run_flow', { mode: 'prod' }), stop(100, 5)]);
      const turn1 = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${token}`).send({ text: 'run prod flow' });
      expect(turn1.status).toBe(201);

      // Confirm the confirmation-required block arrived.
      const hasConfBlock = turn1.text.includes('event: confirmation-required');
      expect(hasConfBlock).toBe(true);

      // Turn 2: decline — the tool should NOT run, model should acknowledge.
      anthropic.enqueue([textDelta('Understood, I cancelled the run.'), stop(30, 5)]);

      const turn2 = await request(httpServer(app))
        .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          formSubmission: { callId: toolUseId, values: { __confirmation: true, confirmed: false } },
        });

      // Must NOT be 400 (regression guard — old IsUUID would reject "toolu_...").
      expect(turn2.status).not.toBe(400);
      expect(turn2.status).toBe(201);

      // No FlowRun should have been created for this org (tool did not execute).
      const runRepo = ds.getRepository(FlowRun);
      const runs = await runRepo.find({ where: { organizationId: orgId, flowId } });
      expect(runs.length).toBe(0);
    });
  });
});
