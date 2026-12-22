import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, ConnectorInstanceUsage, CredentialTestStatusENUM, Flow, FlowVersion, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module.js';
import type { AssistToolContext } from '../../src/assist/tools/types.js';
import { createConnectorInstanceTool } from '../../src/assist/tools/mutation/create-connector-instance.tool.js';
import { updateConnectorInstanceTool } from '../../src/assist/tools/mutation/update-connector-instance.tool.js';
import { ConnectorInstanceInternalService } from '../../src/connectors/internal/connectorInstanceInternal.service.js';
import { ConnectorInstanceService } from '../../src/connectors/services/connectorInstance.service.js';
import { ConnectorRegistryService } from '../../src/connectors/services/connectorRegistry.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { EMPTY_FLOW_GRAPH, deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';

/** ConnectorInstanceService against the real database, with Vault in memory and no vendor calls. */
describe('connector instance lifecycle (e2e)', () => {
  const vault = new Map<string, string>();
  const actor = randomUUID();
  let app: INestApplication;
  let ds: DataSource;
  let fixture: SeededFixture;
  let orgId: string;
  let service: ConnectorInstanceService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: (path: string, value: string) => Promise.resolve(void vault.set(path, value)),
        read: (path: string) => Promise.resolve(vault.get(path)),
        writePolicy: () => Promise.resolve(),
        kvDeleteMetadata: (path: string) => Promise.resolve(void vault.delete(path)),
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
    service = app.get(ConnectorInstanceService);
    fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;
  });

  afterAll(async () => {
    if (orgId) {
      await ds.getRepository(ConnectorInstanceUsage).delete({ organizationId: orgId });
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await deleteSeededOrg(ds, orgId);
    }
    await app?.close();
  });

  afterEach(() => jest.restoreAllMocks());

  async function connectorId(vendor: string): Promise<string> {
    return (await ds.getRepository(Connector).findOneByOrFail({ vendor })).connectorId;
  }

  async function reload(connectorInstanceId: string): Promise<{ instance: ConnectorInstance; stored: Record<string, unknown> }> {
    const instance = await ds.getRepository(ConnectorInstance).findOneByOrFail({ connectorInstanceId, organizationId: orgId });
    const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: instance.secretRefId!, organizationId: orgId });
    return { instance, stored: JSON.parse(vault.get(ref.vaultPath)!) as Record<string, unknown> };
  }

  describe('svc-031-01: a connection whose token was renewed', () => {
    it('can still be tested and get a new client secret, and is renewed again after that', async () => {
      let minted = 0;
      jest.spyOn(global, 'fetch').mockImplementation(() => {
        minted += 1;
        return Promise.resolve(new Response(JSON.stringify({ access_token: `access-${minted}`, refresh_token: `refresh-${minted}`, expires_in: 3600 })));
      });
      const tenantId = randomUUID();
      const clientId = randomUUID();
      const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'Office', credsJson: { tenantId, clientId, clientSecret: 'secret-1', accessToken: 'access-0', refreshToken: 'refresh-0' } } as never, actor);
      // What the OAuth callback stores beside the fields of the form.
      await ds.getRepository(ConnectorInstance).update({ connectorInstanceId, organizationId: orgId }, { metadata: { tenantId, clientId, workspaceId: 'w-1' } });
      const resolver = app.get(ConnectorInstanceInternalService);
      expect((await resolver.resolveCredentialsEnvelope(connectorInstanceId, orgId)).creds).toMatchObject({ accessToken: 'access-1' });
      expect((await reload(connectorInstanceId)).stored).toHaveProperty('accessTokenExpiresAt');

      // Only the vendor probe is replaced: the shape check in front of it is the real one.
      const probe = jest.fn().mockResolvedValue({ ok: true });
      const registry: { getTestAdapter: unknown } = app.get(ConnectorRegistryService);
      jest.spyOn(registry as { getTestAdapter: () => unknown }, 'getTestAdapter').mockReturnValue(probe);
      await expect(service.testInstance(orgId, connectorInstanceId, {})).resolves.toMatchObject({ status: CredentialTestStatusENUM.VERIFIED });
      expect(probe).toHaveBeenCalledWith({ tenantId, clientId, clientSecret: 'secret-1', accessToken: 'access-1', refreshToken: 'refresh-1' });
      await expect(service.testInstance(orgId, connectorInstanceId, { nonsense: 'x' })).rejects.toMatchObject({ status: 400 });

      for (const [change, secret, token] of [
        [{ credsJson: { clientSecret: 'secret-2' } }, 'secret-2', 'access-2'],
        [{ credsJsonPatch: { clientSecret: 'secret-3' } }, 'secret-3', 'access-3'],
      ] as const) {
        await service.update(orgId, connectorInstanceId, change, actor);
        const { instance, stored } = await reload(connectorInstanceId);
        expect(stored).toMatchObject({ clientSecret: secret });
        expect(stored).not.toHaveProperty('accessTokenExpiresAt');
        expect(instance.metadata).toEqual({ tenantId, clientId, workspaceId: 'w-1' });
        expect((await resolver.resolveCredentialsEnvelope(connectorInstanceId, orgId)).creds).toMatchObject({ accessToken: token });
      }
    });
  });

  describe('svc-034-01: delete', () => {
    /** A Slack instance that version 1 of the flow uses, and no newer version. */
    async function instanceUsedByVersion1(name: string) {
      const instance = await service.create(orgId, { connectorId: await connectorId('slack'), name, authType: ConnectorAuthTypeENUM.BOT_TOKEN, credsJson: { botToken: `xoxb-${'0'.repeat(24)}` } } as never, actor);
      const { connectorInstanceId } = instance;
      const flows = ds.getRepository(Flow);
      const flow = await flows.save(flows.create({ organizationId: orgId, name: `flow of ${name}`, isActive: true }));
      const versions = ds.getRepository(FlowVersion);
      const [v1, v2] = await versions.save([1, 2].map((versionNumber) => versions.create({ organizationId: orgId, flowId: flow.flowId, versionNumber, data: EMPTY_FLOW_GRAPH, publishedAt: new Date(), createdByUserId: fixture.seedUserId })));
      await ds.getRepository(ConnectorInstanceUsage).insert({ organizationId: orgId, connectorInstanceId, flowId: flow.flowId, flowVersionId: v1.flowVersionId, vertexId: 'a', vertexName: 'Send' });
      const point = (published: FlowVersion, draft: FlowVersion) => flows.update({ flowId: flow.flowId, organizationId: orgId }, { publishedVersionId: published.flowVersionId, draftVersionId: draft.flowVersionId });
      const exists = () => ds.getRepository(ConnectorInstance).existsBy({ connectorInstanceId, organizationId: orgId });
      const revoke = jest.spyOn(global, 'fetch').mockImplementation(async () => {
        rowAtRevocation.push(await exists());
        return new Response(JSON.stringify({ ok: true }));
      });
      const rowAtRevocation: boolean[] = [];
      return { connectorInstanceId, flow, v1, v2, point, exists, revoke, rowAtRevocation };
    }

    it('works when only an old version used it: the token is revoked after the row is gone, and the version stays', async () => {
      const { connectorInstanceId, v1, v2, point, exists, revoke, rowAtRevocation } = await instanceUsedByVersion1('old use');
      await point(v2, v2);

      await service.delete(orgId, connectorInstanceId, actor);

      expect(await exists()).toBe(false);
      expect(revoke.mock.calls.map(([url]) => url)).toEqual(['https://slack.com/api/auth.revoke']);
      expect(rowAtRevocation).toEqual([false]);
      expect(await ds.getRepository(FlowVersion).existsBy({ flowVersionId: v1.flowVersionId, organizationId: orgId })).toBe(true);
    });

    it.each([false, true])('is refused while the published version uses it, and nothing is revoked (forced: %s)', async (forced) => {
      const { connectorInstanceId, flow, v1, v2, point, exists, revoke } = await instanceUsedByVersion1(`live use ${forced}`);
      await point(v1, v2);

      await expect(service.delete(orgId, connectorInstanceId, actor, forced)).rejects.toMatchObject({ response: { code: 'CONNECTOR_INSTANCE_IN_USE', flows: [{ flowId: flow.flowId, vertexNames: ['Send'] }] } });

      expect(await exists()).toBe(true);
      expect(revoke).not.toHaveBeenCalled();
    });

    it('needs the forced delete while a draft uses it', async () => {
      const { connectorInstanceId, v1, v2, point, exists } = await instanceUsedByVersion1('draft use');
      await point(v2, v1);

      await expect(service.delete(orgId, connectorInstanceId, actor)).rejects.toMatchObject({ response: { code: 'CONNECTOR_INSTANCE_IN_USE' } });
      await service.delete(orgId, connectorInstanceId, actor, true);
      expect(await exists()).toBe(false);
    });
  });

  it('svc-034-02: the Assist tools report what they created and changed', async () => {
    const ctx = { organizationId: orgId, actorUserId: actor, services: { connectorInstances: service, secretRefs: {} } } as unknown as AssistToolContext;
    const created = await createConnectorInstanceTool.handler({ vendor: 's3', name: 'Files' }, ctx);
    expect(created).toEqual({ connectorInstanceId: expect.any(String) as string, name: 'Files', vendor: 's3' });
    const { connectorInstanceId } = created as { connectorInstanceId: string };
    await expect(updateConnectorInstanceTool.handler({ connectorInstanceId, name: 'Files 2' }, ctx)).resolves.toEqual({ connectorInstanceId, name: 'Files 2', vendor: 's3' });
  });
});
