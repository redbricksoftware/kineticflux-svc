import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, ConnectorInstanceUsage, CredentialTestStatusENUM, Flow, FlowVersion, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module.js';
import type { AssistToolContext } from '../../src/assist/tools/types.js';
import { createConnectorInstanceTool } from '../../src/assist/tools/mutation/create-connector-instance.tool.js';
import { updateConnectorInstanceTool } from '../../src/assist/tools/mutation/update-connector-instance.tool.js';
import { ConnectorInstanceInternalService } from '../../src/connectors/internal/connectorInstanceInternal.service.js';
import { ConnectorsModule } from '../../src/connectors/connectors.module.js';
import { ConnectorInstanceService } from '../../src/connectors/services/connectorInstance.service.js';
import { ConnectorRegistryService } from '../../src/connectors/services/connectorRegistry.service.js';
import { connectorRefreshLeaseKey } from '../../src/connectors/internal/credentials/refreshLease.constants.js';
import { ConnectorRefreshLeaseService } from '../../src/connectors/internal/credentials/refreshLease.service.js';
import { SignInRenewalSchedule } from '../../src/connectors/internal/credentials/signInRenewal.schedule.js';
import { RotatedSecretStore } from '../../src/connectors/internal/credentials/rotatedSecret.store.js';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { EMPTY_FLOW_GRAPH, deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';

const urlOf = (input: Parameters<typeof fetch>[0]): string => (input instanceof Request ? input.url : input.toString());
const refreshTokenOf = (init?: RequestInit): string | null => new URLSearchParams(init?.body as string | URLSearchParams).get('refresh_token');

/** ConnectorInstanceService against the real database, with Vault in memory and no vendor calls. */
describe('connector instance lifecycle (e2e)', () => {
  const vault = new Map<string, string>();
  let vaultIsDown = false;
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
        write: (path: string, value: string) => (vaultIsDown ? Promise.reject(new Error('vault is down')) : Promise.resolve(void vault.set(path, value))),
        read: (path: string) => Promise.resolve(vault.get(path)),
        writePolicy: () => Promise.resolve(),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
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
      jest.spyOn(global, 'fetch').mockImplementation((input) => {
        // Services of the app that work in the background use fetch too.
        if (!urlOf(input).startsWith('https://login.microsoftonline.com/')) return Promise.reject(new Error('no network in this test'));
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

  it('svc-032-02: a renewed token that Vault did not take is used, and stored, the next time', async () => {
    const redeemed: (string | null)[] = [];
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      if (!urlOf(input).startsWith('https://login.microsoftonline.com/')) return Promise.reject(new Error('no network in this test'));
      redeemed.push(refreshTokenOf(init));
      return Promise.resolve(new Response(JSON.stringify({ access_token: `access-${redeemed.length}`, refresh_token: `refresh-${redeemed.length}`, expires_in: 3600 })));
    });
    const credsJson = { tenantId: randomUUID(), clientId: randomUUID(), clientSecret: 's', accessToken: 'access-0', refreshToken: 'refresh-0' };
    const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'Office, Vault down', credsJson } as never, actor);
    const accessToken = async () => ((await app.get(ConnectorInstanceInternalService).resolveCredentialsEnvelope(connectorInstanceId, orgId)).creds as { accessToken: string }).accessToken;

    vaultIsDown = true;
    try {
      expect(await accessToken()).toBe('access-1');
      expect(await accessToken()).toBe('access-1');
    } finally {
      vaultIsDown = false;
    }
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ refreshToken: 'refresh-0' });
    expect(await accessToken()).toBe('access-1');
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ refreshToken: 'refresh-1' });
    expect(redeemed).toEqual(['refresh-0']);
  });

  describe('D125: a sign-in to Outreach that no run uses', () => {
    const { OUTREACH_OAUTH_CLIENT_ID, OUTREACH_OAUTH_CLIENT_SECRET } = process.env;
    beforeAll(() => Object.assign(process.env, { OUTREACH_OAUTH_CLIENT_ID: 'app', OUTREACH_OAUTH_CLIENT_SECRET: 'app-secret' }));
    afterAll(() => {
      for (const [name, before] of Object.entries({ OUTREACH_OAUTH_CLIENT_ID, OUTREACH_OAUTH_CLIENT_SECRET })) {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
      }
    });
    /** Signed in ten days ago, of the fourteen that the refresh token lives. */
    const signedIn = async (name: string) => {
      const redeemed: (string | null)[] = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        if (!urlOf(input).startsWith('https://api.outreach.io/')) throw new Error('no network in this test');
        redeemed.push(refreshTokenOf(init));
        const reply = new Response(JSON.stringify({ access_token: `access-${redeemed.length}`, refresh_token: `refresh-${redeemed.length}`, expires_in: 7200 }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        return reply;
      });
      const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('outreach'), name, credsJson: { accessToken: 'access-0-0000000000' } } as never, actor);
      const { secretRefId } = (await reload(connectorInstanceId)).instance;
      const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: secretRefId!, organizationId: orgId });
      vault.set(ref.vaultPath, JSON.stringify({ accessToken: 'access-0', refreshToken: 'refresh-0', accessTokenExpiresAt: 1 }));
      await ds.query(`UPDATE "secret_refs" SET "valueChangedAt" = now() - interval '10 days' WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, orgId]);
      await app.get<Redis>(IB_REDIS_CLIENT, { strict: false }).del(`kf:connector:sign-in-renewal:${secretRefId}`);
      return { connectorInstanceId, redeemed };
    };
    const renewDue = () => app.get(SignInRenewalSchedule, { strict: false }).renewDue(new Date());
    const run = async (id: string) => ((await app.get(ConnectorInstanceInternalService).resolveCredentialsEnvelope(id, orgId)).creds as { accessToken: string }).accessToken;

    it('is renewed once when two servers and a run are at it together, and is not due after that', async () => {
      const { connectorInstanceId, redeemed } = await signedIn('Outreach, two servers');
      const [, , used] = await Promise.all([renewDue(), renewDue(), run(connectorInstanceId)]);
      expect(used).toBe('access-1');
      expect(redeemed).toEqual(['refresh-0']);
      expect((await reload(connectorInstanceId)).stored).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });
      await renewDue();
      expect(redeemed).toEqual(['refresh-0']);
    });

    it('a wrong secret of our own app does not use up the time that is left', async () => {
      const { connectorInstanceId } = await signedIn('Outreach, app secret wrong');
      jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response('{"error":"invalid_client"}', { status: 401 })));
      await renewDue();
      const { instance } = await reload(connectorInstanceId);
      const seconds = await app.get<Redis>(IB_REDIS_CLIENT, { strict: false }).ttl(`kf:connector:sign-in-renewal:${instance.secretRefId}`);
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(86_400);
      expect(instance.lastTestStatus).toBeNull();
    });

    it('a connection that was opened before the mark, or while it was there, can be saved, and the mark stays ours (svc-1030-02)', async () => {
      const { connectorInstanceId } = await signedIn('Outreach, saved from an older page');
      const metadataNow = async () => (await reload(connectorInstanceId)).instance.metadata;
      const save = (metadata: unknown) => service.update(orgId, connectorInstanceId, { metadata } as never, actor);
      const opened = await metadataNow();

      const refused = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response('{"error":"invalid_grant"}', { status: 400 })));
      await renewDue();
      const marked = await metadataNow();
      expect(marked).toHaveProperty('signInRefusedAt');
      await save(opened ?? {});
      expect(await metadataNow()).toEqual(marked);
      await save({ ...opened, signInRefusedAt: '2020-01-01T00:00:00.000Z' });
      expect(await metadataNow()).toEqual(marked);

      refused.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 7200 }))));
      expect(await run(connectorInstanceId)).toBe('access-9');
      await save(marked);
      expect(await metadataNow()).not.toHaveProperty('signInRefusedAt');
    });

    it('one that is over is marked, until somebody enters new credentials (svc-1030-02)', async () => {
      const { connectorInstanceId } = await signedIn('Outreach, over');
      jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response('{"error":"invalid_grant"}', { status: 400 })));
      await renewDue();
      expect((await reload(connectorInstanceId)).instance.lastTestStatus).toBe('FAILED');
    });

    it('a new client secret does not make the refresh token younger', async () => {
      const id = '11111111-2222-4333-8444-555555555555';
      const credsJson = { tenantId: id, clientId: id, clientSecret: 'secret-one-0123456789', accessToken: 'x'.repeat(40), refreshToken: 'refresh-of-day-0-0123456789' };
      const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'client secret changed', credsJson } as never, actor);
      const secretRefId = async () => (await reload(connectorInstanceId)).instance.secretRefId;
      const first = await secretRefId();
      await ds.query(`UPDATE "secret_refs" SET "valueChangedAt" = now() - interval '50 days' WHERE "secretRefId" = $1 AND "organizationId" = $2`, [first, orgId]);
      await service.update(orgId, connectorInstanceId, { credsJsonPatch: { clientSecret: 'secret-two-0123456789' } }, actor);
      const second = await secretRefId();
      expect(second).not.toBe(first);
      const [{ days }] = await ds.query<Array<{ days: string }>>(`SELECT EXTRACT(epoch FROM now() - "valueChangedAt") / 86400 AS days FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2`, [second, orgId]);
      expect(Math.round(Number(days))).toBe(50);
    });

    it('is not lost when Vault does not take the renewed one', async () => {
      const { connectorInstanceId, redeemed } = await signedIn('Outreach, Vault down');
      vaultIsDown = true;
      try {
        await renewDue();
      } finally {
        vaultIsDown = false;
      }
      expect((await reload(connectorInstanceId)).stored).toMatchObject({ refreshToken: 'refresh-0' });
      expect(await run(connectorInstanceId)).toBe('access-1');
      expect((await reload(connectorInstanceId)).stored).toMatchObject({ refreshToken: 'refresh-1' });
      expect(redeemed).toEqual(['refresh-0']);
    });
  });

  it('svc-1015-01: an edit while the vendor renews the token keeps the new refresh token, and one typed in meanwhile too', async () => {
    let answer!: () => void;
    let asked!: () => void;
    const vendorIsAsked = new Promise<void>((resolve) => (asked = resolve));
    const redeemed: (string | null)[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      if (!urlOf(input).startsWith('https://login.microsoftonline.com/')) throw new Error('no network in this test');
      redeemed.push(refreshTokenOf(init));
      const reply = new Response(JSON.stringify({ access_token: `access-${redeemed.length}`, refresh_token: `refresh-${redeemed.length}`, expires_in: 3600 }));
      if (redeemed.length === 1) {
        asked();
        await new Promise<void>((resolve) => (answer = resolve));
      }
      return reply;
    });
    const credsJson = { tenantId: randomUUID(), clientId: randomUUID(), clientSecret: 's-1', accessToken: 'access-0', refreshToken: 'refresh-0' };
    const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'Office, edited', credsJson } as never, actor);
    const run = app.get(ConnectorInstanceInternalService).resolveCredentialsEnvelope(connectorInstanceId, orgId);
    await vendorIsAsked;
    const edit = service.update(orgId, connectorInstanceId, { credsJsonPatch: { clientSecret: 's-2' } }, actor);
    await new Promise((resolve) => setTimeout(resolve, 300));
    answer();
    await Promise.all([run, edit]);
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ clientSecret: 's-2', refreshToken: 'refresh-1' });

    await service.update(orgId, connectorInstanceId, { credsJsonPatch: { refreshToken: 'typed-in' } }, actor);
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ clientSecret: 's-2', refreshToken: 'typed-in' });
  });

  it('svc-1015-01: an edit that sends all credentials waits for the lease, too', async () => {
    const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('gitlab'), name: 'gitlab, all credentials', credsJson: { baseUrl: 'https://one.invalid', accessToken: 'first-token-0000000000' } } as never, actor);
    const { secretRefId } = (await reload(connectorInstanceId)).instance;
    let edited = false;
    let edit: Promise<unknown> | undefined;
    await app.get(ConnectorRefreshLeaseService, { strict: false }).runExclusive(secretRefId!, async () => {
      edit = service.update(orgId, connectorInstanceId, { credsJson: { baseUrl: 'https://one.invalid', accessToken: 'second-token-000000000' } }, actor).then(() => (edited = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(edited).toBe(false);
    });
    await edit;
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ accessToken: 'second-token-000000000' });
  });

  it('svc-1015-01: an edit that waited begins again when the secret is another one by then', async () => {
    const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('gitlab'), name: 'gitlab, two edits', credsJson: { baseUrl: 'https://one.invalid', accessToken: 'first-token-0000000000' } } as never, actor);
    const lease = app.get(ConnectorRefreshLeaseService, { strict: false });
    const taken: string[] = [];
    const runEdit = lease.runEdit.bind(lease);
    jest.spyOn(lease, 'runEdit').mockImplementation(async (id, work) => {
      taken.push(id);
      if (taken.length === 1) await service.update(orgId, connectorInstanceId, { credsJsonPatch: { accessToken: 'second-token-000000000' } }, actor);
      return runEdit(id, work);
    });
    const { secretRefId: first } = (await reload(connectorInstanceId)).instance;
    await service.update(orgId, connectorInstanceId, { credsJsonPatch: { baseUrl: 'https://one.invalid', accessToken: 'third-token-0000000000' } }, actor);
    expect(taken.slice(0, 2)).toEqual([first, first]);
    expect(taken).toHaveLength(3);
    expect(taken[2]).not.toBe(first);
    expect((await reload(connectorInstanceId)).stored).toMatchObject({ accessToken: 'third-token-0000000000' });
  });

  it('svc-915-02: a server that stalls past its lease does not overwrite the newer token', async () => {
    let minted = 0;
    jest.spyOn(global, 'fetch').mockImplementation((input) => {
      if (!urlOf(input).startsWith('https://login.microsoftonline.com/')) return Promise.reject(new Error('no network in this test'));
      minted += 1;
      return Promise.resolve(new Response(JSON.stringify({ access_token: `access-${minted}`, refresh_token: `refresh-${minted}`, expires_in: 3600 })));
    });
    const credsJson = { tenantId: randomUUID(), clientId: randomUUID(), clientSecret: 's', accessToken: 'access-0', refreshToken: 'refresh-0' };
    const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'Office, slow server', credsJson } as never, actor);
    const { secretRefId } = (await reload(connectorInstanceId)).instance;
    const newer = { clientSecret: 's', accessToken: 'access-newer', accessTokenFor: JSON.stringify([credsJson.tenantId, credsJson.clientId]), refreshToken: 'refresh-newer', accessTokenExpiresAt: Date.now() + 3_600_000 };

    // The first server stands still between the vendor's answer and Vault; its lease passes to
    // another one, which stores a newer token.
    const redis = app.select(ConnectorsModule).get<Redis>(IB_REDIS_CLIENT, { strict: true });
    const secrets = app.get(SecretRefService, { strict: false });
    const set = redis.set.bind(redis) as (...args: unknown[]) => Promise<'OK' | null>;
    jest.spyOn(redis, 'set').mockImplementation((async (...args: unknown[]) => {
      const answer = await set(...args);
      if (String(args[0]).includes('rotated-secret') && minted === 1) {
        await set(connectorRefreshLeaseKey(secretRefId!), 'other-server', 'PX', 5_000);
        await secrets.update(orgId, secretRefId!, { value: JSON.stringify(newer) }, 'system-oauth-refresh');
      }
      return answer;
    }) as Redis['set']);
    // It uses the newer token too, and does not redeem it once more.
    await expect(app.get(ConnectorInstanceInternalService).resolveCredentialsEnvelope(connectorInstanceId, orgId)).resolves.toMatchObject({ creds: { accessToken: 'access-newer' } });
    expect(minted).toBe(1);
    expect((await reload(connectorInstanceId)).stored).toEqual(newer);
  });

  describe('svc-994-03: a connection that somebody else changes while it is being saved', () => {
    let n = 0;
    /** Runs `meanwhile` in the first save that follows, after that has read the row and before it writes. */
    function duringNextSave(meanwhile: () => Promise<unknown>): void {
      // As while Redis is away. Otherwise two of them that change the credentials take turns.
      jest.spyOn(app.get(ConnectorRefreshLeaseService, { strict: false }), 'runExclusive').mockImplementation((_id, work) => work(() => Promise.resolve(true), false));
      const inside = service as unknown as { isServiceOwnedSecretRef: (...args: unknown[]) => Promise<boolean> };
      const original = inside.isServiceOwnedSecretRef.bind(service);
      jest.spyOn(inside, 'isServiceOwnedSecretRef').mockImplementationOnce(async (...args) => {
        const answer = await original(...args);
        await meanwhile();
        return answer;
      });
    }
    const gitlab = async () => (await service.create(orgId, { connectorId: await connectorId('gitlab'), name: `gitlab ${++n}`, credsJson: { baseUrl: 'https://one.invalid', accessToken: 'first-token-0000000000' } } as never, actor)).connectorInstanceId;
    const moved = { baseUrl: 'https://two.invalid', accessToken: 'second-token-000000000' };

    it.each([
      ['a save of another field', { enabled: false }, { enabled: false }, moved],
      ['a new name', { name: 'renamed meanwhile' }, { name: 'renamed meanwhile' }, moved],
      ['a new secret', { credsJsonPatch: { accessToken: 'third-token-0000000000' } }, {}, { ...moved, accessToken: 'third-token-0000000000' }],
    ])('%s does not put back the secret of the old address', async (_name, late, expected, creds) => {
      const id = await gitlab();
      duringNextSave(() => service.update(orgId, id, { credsJsonPatch: moved }, actor));
      await service.update(orgId, id, late, actor);
      const { instance, stored } = await reload(id);
      expect(instance).toMatchObject({ ...expected, metadata: { baseUrl: creds.baseUrl } });
      expect(stored).toMatchObject({ accessToken: creds.accessToken });
      expect(await ds.getRepository(SecretRef).existsBy({ secretRefId: instance.secretRefId!, organizationId: orgId, isActive: true })).toBe(true);
    });

    it('nor a secret of a person that was linked to it, which stays', async () => {
      const { secretRefId } = await app.get(SecretRefService, { strict: false }).create(orgId, { name: 'linked to gitlab', kind: SecretKindENUM.GENERIC, value: '{"accessToken":"first-token-0000000000"}' }, actor);
      const { connectorInstanceId: id } = await service.create(orgId, { connectorId: await connectorId('gitlab'), name: 'gitlab linked', secretRefId, metadata: { baseUrl: 'https://one.invalid' } } as never, actor, { managesSecrets: true });
      duringNextSave(() => service.update(orgId, id, { credsJsonPatch: moved }, actor));
      await service.update(orgId, id, { enabled: false }, actor);
      const { instance, stored } = await reload(id);
      expect(instance).toMatchObject({ enabled: false, metadata: { baseUrl: 'https://two.invalid' } });
      expect(stored).toMatchObject({ accessToken: moved.accessToken });
    });

    it('checks the address again: the secret that was entered meanwhile does not go to it', async () => {
      const id = await gitlab();
      duringNextSave(() => service.update(orgId, id, { credsJsonPatch: moved }, actor));
      await expect(service.update(orgId, id, { metadata: { baseUrl: 'https://one.invalid' } }, actor)).rejects.toMatchObject({ response: { code: 'SECRET_REENTRY_REQUIRED' } });
      expect((await reload(id)).instance.metadata).toMatchObject({ baseUrl: 'https://two.invalid' });
    });

    it.each([{ enabled: false }, { credsJsonPatch: { accessToken: 'third-token-0000000000' } }])('one that was deleted meanwhile does not come back: %j', async (late) => {
      const id = await gitlab();
      duringNextSave(() => service.delete(orgId, id, actor));
      await expect(service.update(orgId, id, late, actor)).rejects.toMatchObject({ status: 404 });
      expect(await ds.getRepository(ConnectorInstance).countBy({ connectorInstanceId: id, organizationId: orgId })).toBe(0);
    });
  });

  describe('the secret of an OAuth connection', () => {
    async function connection(name: string, metadata: Record<string, unknown>, sharedWith?: ConnectorInstance) {
      const refs = ds.getRepository(SecretRef);
      const vaultPath = `oauth/${randomUUID()}`;
      const secretRefId = sharedWith?.secretRefId ?? (await refs.save(refs.create({ organizationId: orgId, name: `Slack OAuth — ${name}`, kind: SecretKindENUM.GENERIC, vaultPath, isActive: true }))).secretRefId;
      if (!sharedWith) vault.set(vaultPath, JSON.stringify({ botToken: 'xoxb-1' }));
      const instances = ds.getRepository(ConnectorInstance);
      return instances.save(instances.create({ organizationId: orgId, connectorId: await connectorId('slack'), name, secretRefId, authType: ConnectorAuthTypeENUM.BOT_TOKEN, enabled: true, metadata }));
    }
    const secretIsActive = (i: ConnectorInstance) => ds.getRepository(SecretRef).existsBy({ secretRefId: i.secretRefId!, organizationId: orgId, isActive: true });

    it('is retired with the connection', async () => {
      jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ ok: true }))));
      const instance = await connection('T1', { oauthAccountId: 'T1' });
      await service.delete(orgId, instance.connectorInstanceId, actor);
      expect(await secretIsActive(instance)).toBe(false);
    });

    it('is kept, and not revoked, while another connection uses it', async () => {
      const revoke = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ ok: true }))));
      const first = await connection('T2', { oauthAccountId: 'T2' });
      const second = await connection('T2 again', { oauthAccountId: 'T2' }, first);
      await service.delete(orgId, first.connectorInstanceId, actor);
      expect(revoke.mock.calls.filter(([url]) => urlOf(url).includes('slack.com'))).toHaveLength(0);
      expect(await secretIsActive(second)).toBe(true);
      await service.delete(orgId, second.connectorInstanceId, actor);
      expect(revoke.mock.calls.filter(([url]) => urlOf(url).includes('slack.com'))).toHaveLength(1);
      expect(await secretIsActive(second)).toBe(false);
    });

    it('is kept when one of two connections that use it gets another one (svc-034-09)', async () => {
      const first = await connection('T11', { oauthAccountId: 'T11' });
      const second = await connection('T11 again', { oauthAccountId: 'T11' }, first);
      const changed = await service.update(orgId, first.connectorInstanceId, { credsJson: { botToken: 'xoxb-222222222222-222222222222-abcdefghijklmnopqrstuvwx' } }, actor);
      expect(changed.secretRefId).not.toBe(second.secretRefId);
      expect(await secretIsActive(second)).toBe(true);
    });

    it('svc-915-06: is revoked with the token that has not reached Vault yet', async () => {
      const revoked: string[] = [];
      jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
        if (urlOf(input).includes('slack.com')) revoked.push(new Headers(init?.headers).get('authorization')!);
        return Promise.resolve(new Response(JSON.stringify({ ok: true })));
      });
      const instance = await connection('T5', { oauthAccountId: 'T5' });
      vaultIsDown = true;
      try {
        const store = app.get(RotatedSecretStore, { strict: false });
        await store.save(orgId, instance.secretRefId!, JSON.stringify({ botToken: 'xoxb-1' }), JSON.stringify({ botToken: 'xoxb-2' }), 'system-oauth-refresh', () => Promise.resolve(true));
        await service.delete(orgId, instance.connectorInstanceId, actor);
      } finally {
        vaultIsDown = false;
      }
      expect(revoked).toEqual(['Bearer xoxb-2']);
    });

    it('is kept when the user chose it by hand', async () => {
      jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ ok: true }))));
      const instance = await connection('T3', {});
      await service.delete(orgId, instance.connectorInstanceId, actor);
      expect(await secretIsActive(instance)).toBe(true);
    });

    it('is kept when a client claims an account id of its own', async () => {
      const refs = ds.getRepository(SecretRef);
      const { secretRefId } = await refs.save(refs.create({ organizationId: orgId, name: 'my own secret', kind: SecretKindENUM.GENERIC, vaultPath: `user/${randomUUID()}`, isActive: true }));
      const { connectorInstanceId } = await service.create(orgId, { connectorId: await connectorId('generic_http'), name: 'Forged', authType: ConnectorAuthTypeENUM.BEARER, secretRefId, metadata: { oauthAccountId: 'T1' } } as never, actor, {
        managesSecrets: true,
      });
      const updated = await service.update(orgId, connectorInstanceId, { metadata: { oauthAccountId: 'T1' } }, actor);
      expect(updated.metadata).not.toHaveProperty('oauthAccountId');
      await service.delete(orgId, connectorInstanceId, actor);
      expect(await secretIsActive(updated)).toBe(true);
    });

    it('stays known when the metadata is replaced', async () => {
      const instance = await connection('T4', { oauthAccountId: 'T4' });
      const updated = await service.update(orgId, instance.connectorInstanceId, { metadata: { grantedScopes: 'x' } }, actor);
      expect(updated.metadata).toEqual({ grantedScopes: 'x', oauthAccountId: 'T4' });
    });

    it('is renewed once when two connections that share it are used at the same time', async () => {
      const redeemed: (string | null)[] = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
        if (!urlOf(input).startsWith('https://login.microsoftonline.com/')) throw new Error('no network in this test');
        redeemed.push(refreshTokenOf(init));
        const n = redeemed.length;
        await new Promise((r) => setTimeout(r, 200));
        return new Response(JSON.stringify({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600 }));
      });
      const metadata = { tenantId: randomUUID(), clientId: randomUUID() };
      const first = await service.create(orgId, { connectorId: await connectorId('m365'), name: 'Office A', credsJson: { ...metadata, clientSecret: 's', accessToken: 'access-0', refreshToken: 'refresh-0' } } as never, actor);
      const instances = ds.getRepository(ConnectorInstance);
      const { connectorInstanceId: _id, ...rest } = await instances.findOneByOrFail({ connectorInstanceId: first.connectorInstanceId, organizationId: orgId });
      const second = await instances.save(instances.create({ ...rest, name: 'Office B' }));
      const resolver = app.get(ConnectorInstanceInternalService);
      const creds = await Promise.all([first, second].map((i) => resolver.resolveCredentialsEnvelope(i.connectorInstanceId, orgId)));
      expect(redeemed).toEqual(['refresh-0']);
      expect(creds.map((c) => (c.creds as { accessToken: string }).accessToken)).toEqual(['access-1', 'access-1']);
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
