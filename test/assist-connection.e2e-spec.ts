import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AssistConfigService } from '../src/assist-config/services/assist-config.service.js';
import { AssistMessage } from '../src/assist/entities/assist-message.entity.js';
import { AnthropicProvider } from '../src/assist/llm/anthropic.provider.js';
import { AssistService } from '../src/assist/services/assist.service.js';
import { SecretRefService } from '../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { FakeAnthropic, stop, textDelta, toolUse } from './helpers/anthropic-mock.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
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
});
