import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, IsNull, Not } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, FlowSecretBinding, InputTypeENUM, PermissionENUM, Role, RoleENUM, RoleMembership, SecretRef, uuidv7 } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { isTriggerComponentId } from '../src/assist/tools/trigger/trigger-catalog.js';
import { ComponentService } from '../src/components/services/component.service.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { SecretRefService } from '../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { FakeAnthropic, stop, textDelta, toolUse } from './helpers/anthropic-mock.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, EMPTY_FLOW_GRAPH, seedOrgAndFlow } from './helpers/seedFixtures.js';

/** Assist creates a connection for a vendor with more than one way to sign in (svc-015-03), against the real connector service. */
describe('Assist creates a connection (e2e)', () => {
  const BOT_TOKEN = 'xoxb-1234567890-1234567890-MadeUpForThisTest';
  const vault = new Map<string, unknown>();
  let app: INestApplication;
  let ds: DataSource;
  let model: FakeAnthropic;
  let orgId: string;
  let flowId: string;
  let user: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: (path: string, value: unknown) => Promise.resolve(void vault.set(path, value)),
        read: (path: string) => Promise.resolve(vault.get(path)),
        delete: jest.fn().mockResolvedValue(undefined),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .overrideProvider(AssistConfigService)
      .useValue({ resolveForOrg: jest.fn().mockResolvedValue({ status: 'OK', provider: 'ANTHROPIC', modelId: 'claude-opus-5-6', apiKey: 'sk-test', baseUrl: null }) })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    model = new FakeAnthropic();
    module.get(AssistService).setProviderForTest(new AnthropicProvider(model as never));

    const fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    orgId = fixture.org.organizationId;
    flowId = fixture.flow.flowId;
    user = await bootstrapTestUser(ds, orgId, module.get(JwtService), [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.CONNECTOR_MANAGE], RoleENUM.ADMIN);
  }, 60_000);

  afterAll(async () => {
    await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  it('learns the ways to sign in, corrects a call without one, and never sees the secret', async () => {
    const { variableName } = await app.get(SecretRefService).createFromForm(orgId, flowId, user.user.userId, BOT_TOKEN, 'slack');
    const create = (id: string, extra: object) => toolUse(id, 'create_connector_instance', { vendor: 'slack', name: 'Team Slack', credsJson: { botToken: { variableName } }, ...extra });
    model.enqueue([toolUse('schema', 'get_credential_schema', { vendor: 'slack' }), toolUse('single', 'get_credential_schema', { vendor: 'adp' }), stop()]);
    model.enqueue([create('none', {}), create('foreign', { authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN }), stop()]);
    model.enqueue([create('right', { authType: ConnectorAuthTypeENUM.BOT_TOKEN }), stop()]);
    model.enqueue([textDelta('Connected.'), stop()]);

    const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${user.accessToken}`).send({ text: 'connect Slack' });

    const results = Object.fromEntries(
      turn.text
        .split('\n')
        .filter((l) => l.startsWith('data: {"type":"tool-result"'))
        .map((l) => JSON.parse(l.slice(6)) as { callId: string; result: Record<string, unknown> })
        .map((e) => [e.callId, e.result]),
    );
    expect(results.schema).toMatchObject({ vendor: 'slack', authTypes: ['BOT_TOKEN', 'OAUTH2'] });
    expect(results.single).not.toHaveProperty('authTypes');
    expect(results.none).toMatchObject({ error: true, code: 'AUTHTYPE_REQUIRED' });
    expect(results.foreign).toMatchObject({ error: true, code: 'AUTHTYPE_NOT_ALLOWED' });
    expect(results.right).toMatchObject({ name: 'Team Slack', vendor: 'slack' });

    const instances = await ds.getRepository(ConnectorInstance).find({ where: { organizationId: orgId } });
    expect(instances.map((i) => [i.connectorInstanceId, i.authType])).toEqual([[results.right.connectorInstanceId, 'BOT_TOKEN']]);
    expect(JSON.stringify([...vault.values()])).toContain(BOT_TOKEN);

    const kept = await ds.getRepository(AssistMessage).find({ where: { organizationId: orgId } });
    for (const seen of [turn.text, JSON.stringify(kept), JSON.stringify(model)]) expect(seen).not.toContain(BOT_TOKEN);
  });

  it('does for staff who impersonate a person no more than that person may do (svc-1003-02)', async () => {
    const jwt = app.get(JwtService);
    const memberships = ds.getRepository(RoleMembership);
    const member = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
    const staff = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE, PermissionENUM.FLOW_EDIT, PermissionENUM.CONNECTOR_MANAGE]);
    const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.PLATFORM_ADMIN });
    await memberships.save(memberships.create({ userId: staff.user.userId, organizationId: undefined, roleId, isActive: true }));
    const post = (path: string, body: object) =>
      request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${staff.accessToken}`)
        .set({ 'X-Impersonation-Elevate': '1', 'X-Impersonation-Reason': Buffer.from('connects Slack for ticket SUP-9003').toString('base64') })
        .send(body);
    try {
      await post('/platform/impersonate', { targetUserId: member.user.userId, targetOrgId: orgId, reason: 'assistant e2e (SUP-9003)' }).expect(201);
      const connection = { vendor: 'slack', name: 'By staff', authType: ConnectorAuthTypeENUM.BOT_TOKEN, credsJson: { botToken: { variableName: 'KF_VAR_none' } } };
      await post(`/organizations/${orgId}/connectors`, {}).expect(403);

      model.enqueue([toolUse('staff', 'create_connector_instance', connection), stop()]);
      model.enqueue([textDelta('No.'), stop()]);
      const turn = await post(`/organizations/${orgId}/flows/${flowId}/assist/messages`, { text: 'connect Slack' });
      expect(turn.text).toContain('"code":"tool_permission_denied"');

      // With the right, but the session ends, or the person loses it, between two answers of the model (svc-1008-02).
      const list = (id: string) => [toolUse(id, 'get_credential_schema', { vendor: 'slack' }), stop()];
      const endSession = () => ds.query(`UPDATE impersonation_sessions SET "endedAt" = now() WHERE "adminUserId" = $1`, [staff.user.userId]);
      const asked = async (between: () => Promise<unknown>) => {
        async function* answer(id: string, first: () => Promise<unknown>) {
          await first();
          yield* list(id);
        }
        model.messages.stream.mockReturnValueOnce(answer('before', () => Promise.resolve())).mockReturnValueOnce(answer('after', between));
        model.enqueue([textDelta('Done.'), stop()]);
        const { text } = await post(`/organizations/${orgId}/flows/${flowId}/assist/messages`, { text: 'which fields has Slack' });
        return ['before', 'after'].map((id) => text.split('\n').some((l) => l.includes('"type":"tool-result"') && l.includes(`"callId":"${id}"`) && !l.includes('tool_permission_denied')));
      };
      expect(await asked(() => Promise.resolve())).toEqual([true, true]);
      expect(await asked(endSession)).toEqual([true, false]);
    } finally {
      await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [staff.user.userId]);
      for (const [table, column] of [
        ['impersonation_sessions', 'adminUserId'],
        ['platform_audit_logs', 'actorUserId'],
        ['platform_event_logs', 'actorUserId'],
        ['role_memberships', 'userId'],
      ])
        await ds.query(`DELETE FROM ${table} WHERE "${column}" = $1`, [staff.user.userId]);
      await deleteBootstrappedUser(ds, member);
    }
  });

  it('gives a step the secret that the user typed, so that the flow can be saved with it (svc-015-08)', async () => {
    const component = app
      .get(ComponentService)
      .listManifests()
      .find((c) => !isTriggerComponentId(c.componentId) && c.inputs.some((i) => i.type === InputTypeENUM.SECRET && !i.activeWhen))!;
    const fieldName = component.inputs.find((i) => i.type === InputTypeENUM.SECRET && !i.activeWhen)!.name;
    const secrets = app.get(SecretRefService);
    const { variableName, secretRefId } = await secrets.createFromForm(orgId, flowId, user.user.userId, 'made-up-for-this-test', 'step');
    // A secret that svc made for itself is not for flows.
    const own = await ds.getRepository(SecretRef).findOneByOrFail({ organizationId: orgId, madeFor: Not(IsNull()) });
    expect(await secrets.idsForFlowsByName(orgId, [variableName, own.name, 'KF_VAR_none'])).toEqual(new Map([[variableName, secretRefId]]));
    expect(await secrets.idsForFlowsByName(uuidv7(), [variableName])).toEqual(new Map());

    model.enqueue([toolUse('step', 'add_node', { componentId: component.componentId, position: { x: 0, y: 0 }, initialConfig: { [fieldName]: { variableName } } }), stop()]);
    model.enqueue([textDelta('Added.'), stop()]);
    const turn = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/assist/messages`).set('Authorization', `Bearer ${user.accessToken}`).send({ text: 'add the step' });
    expect(turn.text).not.toContain('flow_persist_failed');

    const flow = await request(httpServer(app)).get(`/organizations/${orgId}/flows/${flowId}`).set('Authorization', `Bearer ${user.accessToken}`);
    expect(JSON.stringify(flow.body)).toContain(`"${fieldName}":"${secretRefId}"`);
    expect(await ds.getRepository(FlowSecretBinding).countBy({ flowId, secretRefId })).toBeGreaterThan(0);
  });
});
