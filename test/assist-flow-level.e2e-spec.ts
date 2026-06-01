import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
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
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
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
    assistService = module.get(AssistService);
    anthropic = new FakeAnthropic();
    assistService.setAnthropicClientForTest(anthropic);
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
    const rawSecret = 'xoxb-real-slack-token-12345-MUST-NOT-LEAK-TO-LLM';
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

    // Drop the script the dispatch loop already consumed and queue the
    // resume-turn response.
    anthropic.messages.stream.mockClear();
    anthropic.enqueue([textDelta('Got it'), stop()]);

    // 3rd turn — submit form with variableName replacing the secret.
    res = await request(httpServer(app))
      .post(`/organizations/${orgId}/flows/${flowId}/assist/messages`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        formSubmission: { callId, values: { apiKey: { variableName } } },
      });
    expect(res.status).toBe(201);

    // Critical assertion: the raw secret value must NEVER appear in any payload
    // sent to the Anthropic SDK across any of the three turns.
    const allLlmCalls = anthropic.messages.stream.mock.calls.flat();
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
});
