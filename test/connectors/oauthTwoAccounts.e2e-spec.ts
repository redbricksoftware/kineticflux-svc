import { createHmac, randomUUID } from 'node:crypto';
import { INestApplication, Type, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, PermissionENUM, SecretAccessLog, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { oauthCallbackCspMiddleware } from '../../src/httpHardening.js';
import { AdrollOauthService } from '../../src/connectors/services/adrollOauth.service.js';
import { AirtableOauthService } from '../../src/connectors/services/airtableOauth.service.js';
import { ConnectorInstanceService } from '../../src/connectors/services/connectorInstance.service.js';
import { DocusignOauthService } from '../../src/connectors/services/docusignOauth.service.js';
import { Dynamics365OauthService } from '../../src/connectors/services/dynamics365Oauth.service.js';
import { GoogleOauthService } from '../../src/connectors/services/googleOauth.service.js';
import { GustoOauthService } from '../../src/connectors/services/gustoOauth.service.js';
import { IntercomOauthService } from '../../src/connectors/services/intercomOauth.service.js';
import { JiraOauthService } from '../../src/connectors/services/jiraOauth.service.js';
import { LinearOauthService } from '../../src/connectors/services/linearOauth.service.js';
import { LinkedinOauthService } from '../../src/connectors/services/linkedinOauth.service.js';
import { MicrosoftOauthService } from '../../src/connectors/services/microsoftOauth.service.js';
import { MondayOauthService } from '../../src/connectors/services/mondayOauth.service.js';
import { NotionOauthService } from '../../src/connectors/services/notionOauth.service.js';
import { OutreachOauthService } from '../../src/connectors/services/outreachOauth.service.js';
import { PinterestOauthService } from '../../src/connectors/services/pinterestOauth.service.js';
import { PowerBiOauthService } from '../../src/connectors/services/powerBiOauth.service.js';
import { QuickbooksOauthService } from '../../src/connectors/services/quickbooksOauth.service.js';
import { RingcentralOauthService } from '../../src/connectors/services/ringcentralOauth.service.js';
import { ShopifyOauthService } from '../../src/connectors/services/shopifyOauth.service.js';
import { SlackOauthService } from '../../src/connectors/services/slackOauth.service.js';
import { SquareOauthService } from '../../src/connectors/services/squareOauth.service.js';
import { XeroOauthService } from '../../src/connectors/services/xeroOauth.service.js';
import { ZendeskOauthService } from '../../src/connectors/services/zendeskOauth.service.js';
import { ZoomOauthService } from '../../src/connectors/services/zoomOauth.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';

type Account = 1 | 2;
interface Vendor {
  service: Type<unknown>;
  /** Overrides of the token answer, which has access_token, refresh_token and expires_in. */
  token?: (n: Account, accessToken: string) => Record<string, unknown>;
  /** Other vendor answers, by a part of the URL. */
  api?: Record<string, (n: Account) => unknown>;
  startArgs?: (n: Account) => unknown[];
  callbackArgs?: (n: Account, state: string) => unknown[];
}

const uuid = (n: Account) => `0000000${n}-0000-4000-8000-000000000000`;
const idToken = (n: Account) => `e30.${Buffer.from(JSON.stringify({ sub: `ms-sub-${n}`, tid: uuid(1) })).toString('base64url')}.sig`;
const microsoft = { token: (n: Account) => ({ id_token: idToken(n) }) };

/** Two accounts of each vendor that have as much in common as the vendor allows. */
const VENDORS: Record<string, Vendor> = {
  adroll: { service: AdrollOauthService, api: { get_advertisables: (n) => ({ results: [], data: { results: [{ eid: `EID${n}`, name: 'Same name' }] } }) } },
  airtable: { service: AirtableOauthService, api: { '/v0/meta/whoami': (n) => ({ id: `usr${n}` }) } },
  docusign: { service: DocusignOauthService, api: { userinfo: (n) => ({ sub: uuid(1), accounts: [{ account_id: uuid(n), is_default: true, account_name: 'Same name', base_uri: 'https://demo.docusign.net' }] }) } },
  dynamics365: { service: Dynamics365OauthService, ...microsoft, startArgs: () => ['https://same.crm.dynamics.com'] },
  google: { service: GoogleOauthService, api: { userinfo: (n) => ({ sub: `google-${n}`, email: 'same@example.com' }) } },
  gusto: { service: GustoOauthService, api: { token_info: (n) => ({ resource: { type: 'Company', uuid: uuid(n) } }) } },
  intercom: { service: IntercomOauthService, api: { 'api.intercom.io/me': (n) => ({ type: 'admin', id: '1', app: { id_code: `app${n}`, name: 'Same name' } }) } },
  jira: { service: JiraOauthService, api: { 'accessible-resources': (n) => [{ id: uuid(n), name: 'Same name' }] } },
  linear: { service: LinearOauthService, api: { 'api.linear.app/graphql': (n) => ({ data: { organization: { id: uuid(n), name: 'Same name', projectStatuses: [] } } }) } },
  linkedin: { service: LinkedinOauthService, api: { userinfo: (n) => ({ sub: `person${n}`, name: 'Same name' }) } },
  m365: { service: MicrosoftOauthService, ...microsoft },
  monday: { service: MondayOauthService, api: { 'api.monday.com/v2': (n) => ({ data: { me: { id: '1', account: { id: `${n}`, name: 'Same name' } } } }) } },
  notion: { service: NotionOauthService, token: (n) => ({ workspace_id: uuid(n), workspace_name: 'Same name', bot_id: uuid(n) }) },
  outreach: { service: OutreachOauthService, token: (n, accessToken) => ({ access_token: `e30.${Buffer.from(JSON.stringify({ org_user_id: 1, sub: `same@org${n}.test` })).toString('base64url')}.${accessToken}` }) },
  pinterest: { service: PinterestOauthService, api: { user_account: (n) => ({ id: `${n}`, username: 'same_name' }) } },
  'power-bi': { service: PowerBiOauthService, ...microsoft },
  quickbooks: { service: QuickbooksOauthService, callbackArgs: (n, state) => ['code', state, `100000${n}`] },
  ringcentral: { service: RingcentralOauthService, startArgs: () => ['production'], api: { '/extension/~': (n) => ({ id: n, account: { id: '7' } }) } },
  shopify: {
    service: ShopifyOauthService,
    startArgs: (n) => [`shop-${n}.myshopify.com`],
    callbackArgs: (_n, state) => {
      const query = { code: 'code', state };
      const message = Object.entries(query).map(([k, v]) => `${k}=${v}`);
      return ['code', state, { ...query, hmac: createHmac('sha256', 'client-secret').update(message.join('&')).digest('hex') }];
    },
  },
  slack: { service: SlackOauthService, token: (n) => ({ ok: true, team: { id: `T${n}`, name: 'Same name' } }) },
  square: { service: SquareOauthService, token: (n) => ({ merchant_id: `M${n}`, expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString() }), api: { '/v2/locations': (n) => ({ locations: [{ id: `L${n}`, name: 'Same name' }] }) } },
  xero: { service: XeroOauthService, api: { '/connections': (n) => [{ tenantId: uuid(n), tenantType: 'ORGANISATION', tenantName: 'Same name' }] } },
  zendesk: { service: ZendeskOauthService, startArgs: (n) => [`desk${n}`] },
  zoom: { service: ZoomOauthService, api: { 'users/me': (n) => ({ id: `u${n}`, account_id: 'same' }) } },
};

const ENV = Object.fromEntries(
  [
    ...['AIRTABLE', 'DOCUSIGN', 'INTERCOM', 'JIRA', 'LINEAR', 'LINKEDIN', 'MICROSOFT', 'MONDAY', 'NOTION', 'OUTREACH', 'PINTEREST', 'QUICKBOOKS', 'RINGCENTRAL', 'SHOPIFY', 'XERO', 'ZENDESK', 'ZOOM'].map((v) => [v, `${v}_OAUTH`]),
    ...['ADROLL', 'GOOGLE', 'GUSTO', 'SLACK', 'SQUARE'].map((v) => [v, v]),
  ].flatMap(([vendor, client]) => [
    [`${client}_CLIENT_ID`, 'client-id'],
    [`${client}_CLIENT_SECRET`, 'client-secret'],
    [`${vendor}_OAUTH_STATE_SECRET`, 's'.repeat(64)],
    [`${vendor}_OAUTH_REDIRECT_URI`, 'https://kineticflux.test/callback'],
  ]),
) as Record<string, string>;

/** svc-040-02: connecting an account must never touch the connection of another account. */
describe('OAuth connections of two accounts with the same label (e2e)', () => {
  const vault = new Map<string, string>();
  const actor = randomUUID();
  const envBefore = { ...process.env };
  let app: INestApplication;
  let ds: DataSource;
  let fixture: SeededFixture;
  let orgId: string;

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: (path: string, value: string) => Promise.resolve(void vault.set(path, value)),
        read: (path: string) => Promise.resolve(vault.get(path)),
        writePolicy: () => Promise.resolve(),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: (path: string) => Promise.resolve(void vault.delete(path)),
      })
      .compile();
    app = module.createNestApplication();
    app.use(oauthCallbackCspMiddleware());
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;
  });

  afterAll(async () => {
    if (orgId) {
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await deleteSeededOrg(ds, orgId);
    }
    await app?.close();
    for (const k of Object.keys(ENV)) {
      if (envBefore[k] === undefined) delete process.env[k];
      else process.env[k] = envBefore[k];
    }
  });

  afterEach(() => jest.restoreAllMocks());

  function vendorAnswers(vendor: Vendor, n: Account, accessToken: string): void {
    jest.spyOn(global, 'fetch').mockImplementation((input) => {
      const url = input instanceof Request ? input.url : String(input);
      const answer = Object.entries(vendor.api ?? {}).find(([part]) => url.includes(part))?.[1](n) ?? { access_token: accessToken, refresh_token: `refresh-${accessToken}`, expires_in: 3600, ...vendor.token?.(n, accessToken) };
      return Promise.resolve(new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } }));
    });
  }

  async function connect(vendor: Vendor, n: Account, accessToken: string, organizationId = orgId, renews?: string, meanwhile?: () => Promise<unknown>): Promise<string> {
    vendorAnswers(vendor, n, accessToken);
    const service = app.get<{ buildAuthorizeUrl(...args: unknown[]): string | Promise<string>; completeCallback(...args: unknown[]): Promise<{ connectorInstanceId: string }> }>(vendor.service);
    const url = await service.buildAuthorizeUrl(organizationId, actor, ...(vendor.startArgs?.(n) ?? []), renews);
    const state = new URL(url).searchParams.get('state')!;
    await meanwhile?.();
    return (await service.completeCallback(...(vendor.callbackArgs?.(n, state) ?? ['code', state]))).connectorInstanceId;
  }

  async function stored(connectorInstanceId: string, organizationId = orgId) {
    const instance = await ds.getRepository(ConnectorInstance).findOneByOrFail({ connectorInstanceId, organizationId });
    const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: instance.secretRefId!, organizationId });
    const secret = JSON.parse(vault.get(ref.vaultPath)!) as { accessToken?: string; refreshToken?: string; botToken?: string };
    return { instance, ref, token: (secret.accessToken ?? secret.botToken ?? secret.refreshToken?.replace('refresh-', ''))?.split('.').pop() };
  }

  it.each(Object.keys(VENDORS))('%s: each account keeps its own connection, also after a rename', async (key) => {
    const vendor = VENDORS[key];
    const first = await connect(vendor, 1, 'a-1');
    await ds.getRepository(ConnectorInstance).update({ connectorInstanceId: first, organizationId: orgId }, { name: `${key} of the first account` });

    const second = await connect(vendor, 2, 'b-1');
    expect(second).not.toBe(first);
    expect(await stored(first)).toMatchObject({ token: 'a-1', ref: { isActive: true }, instance: { name: `${key} of the first account` } });
    expect(await stored(second)).toMatchObject({ token: 'b-1', ref: { isActive: true } });

    expect(await connect(vendor, 1, 'a-2')).toBe(first);
    expect(await connect(vendor, 2, 'b-2')).toBe(second);
    expect(await stored(first)).toMatchObject({ token: 'a-2', ref: { isActive: true }, instance: { name: `${key} of the first account` } });
    expect(await stored(second)).toMatchObject({ token: 'b-2', ref: { isActive: true } });
  });

  it.each(Object.keys(VENDORS))('%s: two accounts can be connected without a rename in between', async (key) => {
    const { organization, remove } = await otherOrg();
    try {
      const first = await connect(VENDORS[key], 1, 'a-1', organization);
      const second = await connect(VENDORS[key], 2, 'b-1', organization);
      expect(second).not.toBe(first);
      expect(await stored(first, organization)).toMatchObject({ token: 'a-1' });
      expect(await stored(second, organization)).toMatchObject({ token: 'b-1' });
    } finally {
      await remove();
    }
  });

  async function otherOrg() {
    const other = await seedOrgAndFlow(ds);
    const organization = other.org.organizationId;
    const remove = async () => {
      await ds.getRepository(ConnectorInstance).delete({ organizationId: organization });
      await ds.getRepository(SecretRef).delete({ organizationId: organization });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: organization });
      await deleteSeededOrg(ds, organization);
    };
    return { organization, remove };
  }

  describe('svc-915-04: a token that sees both accounts', () => {
    const SEES_BOTH: Record<string, Vendor> = {
      adroll: { service: AdrollOauthService, api: { get_advertisables: () => ({ results: [], data: { results: [{ eid: 'EID1' }, { eid: 'EID2' }] } }) } },
      jira: { service: JiraOauthService, api: { 'accessible-resources': () => [{ id: uuid(1) }, { id: uuid(2) }] } },
      xero: { service: XeroOauthService, api: { '/connections': () => [1, 2].map((n) => ({ tenantId: uuid(n as Account), tenantType: 'ORGANISATION' })) } },
    };

    it.each(Object.keys(SEES_BOTH))('%s: connects the second account, and then renews the one that was renewed longest ago', async (key) => {
      const { organization, remove } = await otherOrg();
      try {
        const first = await connect(VENDORS[key], 1, 'a-1', organization);
        const second = await connect(SEES_BOTH[key], 2, 'b-1', organization);
        expect(second).not.toBe(first);
        expect(await stored(first, organization)).toMatchObject({ token: 'a-1' });
        expect(await connect(SEES_BOTH[key], 1, 'a-2', organization)).toBe(first);
        expect(await connect(SEES_BOTH[key], 2, 'b-2', organization)).toBe(second);
      } finally {
        await remove();
      }
    });

    it('xero: takes the account that was chosen in this sign-in', async () => {
      const { organization, remove } = await otherOrg();
      const signIn = (id: string) => `e30.${Buffer.from(JSON.stringify({ authentication_event_id: id })).toString('base64url')}.sig`;
      const bothWithEvent = { service: XeroOauthService, api: { '/connections': () => [1, 2].map((n) => ({ tenantId: uuid(n as Account), tenantType: 'ORGANISATION', authEventId: `event-${n}` })) } };
      try {
        const second = await connect(bothWithEvent, 2, signIn('event-2'), organization);
        expect((await stored(second, organization)).instance.metadata).toMatchObject({ tenantId: uuid(2) });
        expect(await connect(bothWithEvent, 2, signIn('event-2'), organization)).toBe(second);
      } finally {
        await remove();
      }
    });
  });

  describe('svc-1037-01: signing in again for one connection', () => {
    /** All that a refused sign-in must leave as it was. Its value in Vault belongs to nothing, and is destroyed later like any other. */
    async function everything(organizationId: string) {
      const [instances, refs, log] = await Promise.all([
        ds.getRepository(ConnectorInstance).find({ where: { organizationId }, order: { connectorInstanceId: 'ASC' } }),
        ds.getRepository(SecretRef).find({ where: { organizationId }, order: { secretRefId: 'ASC' } }),
        ds.getRepository(SecretAccessLog).countBy({ organizationId }),
      ]);
      return JSON.stringify({ instances, refs, log });
    }

    it.each(Object.keys(VENDORS))('%s: renews that connection, and nothing when the sign-in is of another account', async (key) => {
      const { organization, remove } = await otherOrg();
      try {
        const first = await connect(VENDORS[key], 1, 'a-1', organization);
        await ds.getRepository(ConnectorInstance).update({ connectorInstanceId: first, organizationId: organization }, { name: 'Mine' });
        const before = await everything(organization);

        const refusal = await connect(VENDORS[key], 2, 'b-1', organization, first).catch((e: unknown) => e);
        expect(refusal).toMatchObject({ response: { statusCode: 409, code: 'SIGN_IN_OTHER_ACCOUNT', connection: 'Mine', account: expect.stringMatching(/./) as string } });
        expect(await everything(organization)).toBe(before);

        expect(await connect(VENDORS[key], 1, 'a-2', organization, first)).toBe(first);
        expect(await stored(first, organization)).toMatchObject({ token: 'a-2', ref: { isActive: true }, instance: { name: 'Mine' } });
        expect(await ds.getRepository(ConnectorInstance).countBy({ organizationId: organization })).toBe(1);
      } finally {
        await remove();
      }
    });

    it.each([
      ['shopify', (n: Account) => [`shop-${n}.myshopify.com`], 'shop-1.myshopify.com'],
      ['dynamics365', (n: Account) => [`https://org${n}.crm.dynamics.com`], 'https://org1.crm.dynamics.com ms-sub-1'],
      ['ringcentral', (n: Account) => [n === 1 ? 'production' : 'sandbox'], 'production/7/1'],
    ])('%s: another address typed before the sign-in is refused with the one of the connection', async (key, startArgs, account) => {
      const { organization, remove } = await otherOrg();
      // The same person everywhere, so that only the address differs.
      const vendor: Vendor = { ...VENDORS[key], startArgs, token: () => ({ id_token: idToken(1) }), api: { '/extension/~': () => ({ id: 1, account: { id: '7' } }) } };
      try {
        const first = await connect(vendor, 1, 'a-1', organization);
        const before = await everything(organization);
        await expect(connect(vendor, 2, 'b-1', organization, first)).rejects.toMatchObject({ response: { code: 'SIGN_IN_OTHER_ACCOUNT', account } });
        expect(await everything(organization)).toBe(before);
      } finally {
        await remove();
      }
    });

    const both = (n: number) => ({ tenantId: uuid(n as Account), tenantType: 'ORGANISATION', tenantName: `Org ${n}`, authEventId: `event-${n}` });
    const chose = (n: number) => `e30.${Buffer.from(JSON.stringify({ authentication_event_id: `event-${n}` })).toString('base64url')}`;
    const SEES_BOTH: Record<string, Vendor> = {
      adroll: { service: AdrollOauthService, api: { get_advertisables: () => ({ results: [], data: { results: [{ eid: 'EID1' }, { eid: 'EID2' }] } }) } },
      jira: { service: JiraOauthService, api: { 'accessible-resources': () => [{ id: uuid(1) }, { id: uuid(2) }] } },
      // Xero says which one was chosen this time, but the token is good for all that were ever connected.
      xero: { service: XeroOauthService, api: { '/connections': () => [1, 2].map(both) }, token: (_n, accessToken) => ({ access_token: `${chose(2)}.${accessToken}` }) },
    };

    it.each(Object.keys(SEES_BOTH))('%s: a token that sees another account too, which has no connection', async (key) => {
      const { organization, remove } = await otherOrg();
      try {
        const first = await connect(VENDORS[key], 1, 'a-1', organization);
        await ds.query(`UPDATE "connector_instances" SET "metadata" = "metadata" || '{"signInRefusedAt":"2026-12-01T00:00:00.000Z"}' WHERE "connectorInstanceId" = $1`, [first]);
        expect(await connect(SEES_BOTH[key], 1, 'a-2', organization, first)).toBe(first);
        const { token, instance } = await stored(first, organization);
        expect({ token, refusedAt: instance.metadata?.signInRefusedAt }).toEqual({ token: 'a-2', refusedAt: undefined });
        expect(await ds.getRepository(ConnectorInstance).countBy({ organizationId: organization })).toBe(1);

        // Also when its fields were cleared by hand, so that only the secret still says whose it is. The second one, as the first of the list is what is taken when nothing is known.
        const second = await connect(VENDORS[key], 2, 'b-1', organization);
        await ds.query(`UPDATE "connector_instances" SET "metadata" = '{"oauthAccountId":null}' WHERE "connectorInstanceId" = $1`, [second]);
        expect(await connect({ ...SEES_BOTH[key], token: undefined }, 2, 'b-2', organization, second)).toBe(second);
        expect(await stored(second, organization)).toMatchObject({ token: 'b-2', ref: { isActive: true } });
      } finally {
        await remove();
      }
    });

    it('is refused when the connection was deleted, or got other credentials, while the user was at the vendor', async () => {
      const { organization, remove } = await otherOrg();
      const instances = app.get(ConnectorInstanceService);
      try {
        const first = await connect(VENDORS.m365, 1, 'a-1', organization);
        const byHand = () => instances.update(organization, first, { credsJson: { tenantId: randomUUID(), clientId: randomUUID(), accessToken: 'by hand', refreshToken: 'refresh' } }, actor);
        await expect(connect(VENDORS.m365, 1, 'a-2', organization, first, byHand)).rejects.toMatchObject({ response: { code: 'SIGN_IN_ACCOUNT_UNKNOWN' } });
        expect(await stored(first, organization)).toMatchObject({ token: 'by hand', ref: { isActive: true } });

        await expect(connect(VENDORS.m365, 1, 'a-3', organization, first, () => instances.delete(organization, first, actor, true))).rejects.toMatchObject({ response: { code: 'SIGN_IN_CONNECTION_GONE' } });
        expect(await ds.getRepository(ConnectorInstance).countBy({ organizationId: organization })).toBe(0);
      } finally {
        await remove();
      }
    });

    it.each([
      ['for that connection', true],
      ['for whichever has the account', false],
    ])('the connection is deleted at the very moment of the callback, of a sign-in %s', async (_name, renews) => {
      const { organization, remove } = await otherOrg();
      const deletion = ds.createQueryRunner();
      try {
        const first = await connect(VENDORS.jira, 1, 'a-1', organization);
        const { secretRefId } = await ds.getRepository(SecretRef).findOneByOrFail({ organizationId: organization });
        let committed: Promise<void> | undefined;
        // As ConnectorInstanceService.delete: the connection is gone, and its secret goes in a transaction of its own.
        const meanwhile = async () => {
          await ds.getRepository(ConnectorInstance).delete({ connectorInstanceId: first, organizationId: organization });
          await deletion.startTransaction();
          const [{ pid }] = await deletion.manager.query<Array<{ pid: number }>>(`SELECT pg_backend_pid() AS pid`);
          await deletion.query(`DELETE FROM "secret_refs" WHERE "secretRefId" = $1`, [secretRefId]);
          committed = (async () => {
            const waits = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).length > 0;
            for (let i = 0; i < 200 && !(await waits()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
            expect(await waits()).toBe(true);
            await deletion.commitTransaction();
          })();
        };
        const again = connect(VENDORS.jira, 1, 'a-2', organization, renews ? first : undefined, meanwhile);
        if (renews) await expect(again).rejects.toMatchObject({ response: { code: 'SIGN_IN_CONNECTION_GONE' } });
        else expect(await stored(await again, organization)).toMatchObject({ token: 'a-2', ref: { isActive: true } });
        await committed;
      } finally {
        if (deletion.isTransactionActive) await deletion.rollbackTransaction();
        await deletion.release();
        await remove();
      }
    });

    it("a person's own secret with the name of svc's is linked to a connection at the very moment of the callback: neither waits for the other", async () => {
      const { organization, remove } = await otherOrg();
      const link = ds.createQueryRunner();
      try {
        const first = await connect(VENDORS.jira, 1, 'a-1', organization);
        const zoom = await connect(VENDORS.zoom, 1, 'z-1', organization);
        const refs = ds.getRepository(SecretRef);
        const { ref } = await stored(first, organization);
        await refs.update({ secretRefId: ref.secretRefId, organizationId: organization }, { name: 'renamed' });
        const own = await refs.save({ organizationId: organization, name: ref.name, kind: ref.kind, vaultPath: `x/${randomUUID()}`, isActive: true });

        await link.startTransaction();
        const [{ pid }] = await link.manager.query<Array<{ pid: number }>>(`SELECT pg_backend_pid() AS pid`);
        await link.query(`SELECT 1 FROM "connector_instances" WHERE "connectorInstanceId" = $1 FOR UPDATE`, [zoom]);
        const again = connect(VENDORS.jira, 1, 'a-2', organization, first);
        const settled = again.catch(() => undefined);
        const waits = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).length > 0;
        for (let i = 0; i < 200 && !(await waits()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await waits()).toBe(true);
        // TRG_connector_instances_made_for updates the secret too.
        await link.query(`UPDATE "connector_instances" SET "secretRefId" = $1 WHERE "connectorInstanceId" = $2`, [own.secretRefId, zoom]);
        await link.commitTransaction();
        await settled;

        expect(await again).toBe(first);
        expect(await stored(first, organization)).toMatchObject({ token: 'a-2', ref: { isActive: true } });
        expect(await refs.findOneByOrFail({ secretRefId: own.secretRefId, organizationId: organization })).toMatchObject({ name: ref.name, isActive: true, madeFor: SecretMadeForENUM.OAUTH });
      } finally {
        if (link.isTransactionActive) await link.rollbackTransaction();
        await link.release();
        await remove();
      }
    });

    it('over HTTP: start checks the connection, the state carries it, and the popup says whose it is', async () => {
      const { organization, remove } = await otherOrg();
      const server = app.getHttpServer() as Parameters<typeof request>[0];
      const jwt = app.get(JwtService, { strict: false });
      const manager = await bootstrapTestUser(ds, organization, jwt, [PermissionENUM.CONNECTOR_MANAGE]);
      const reader = await bootstrapTestUser(ds, organization, jwt, [PermissionENUM.FLOW_READ]);
      const start = (body: object | undefined, vendor = 'jira', as = manager) => request(server).post(`/organizations/${organization}/connectors/${vendor}/oauth/start`).set('Authorization', `Bearer ${as.accessToken}`).send(body);
      try {
        const first = await connect({ ...VENDORS.jira, api: { 'accessible-resources': () => [{ id: uuid(1), name: 'Site A' }] } }, 1, 'a-1', organization);
        const token = await ds.getRepository(SecretRef).findOneByOrFail({ organizationId: organization });
        const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'jira' });
        const linked = await ds.getRepository(SecretRef).save({ organizationId: organization, name: 'of a person', kind: token.kind, vaultPath: `x/${randomUUID()}`, isActive: true });
        const byHand = await ds.getRepository(ConnectorInstance).save({ organizationId: organization, connectorId, name: 'By hand', secretRefId: linked.secretRefId, authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN, enabled: true, metadata: {} });

        const ofAnotherOrg = await connect(VENDORS.jira, 1, 'elsewhere');
        expect((await start({ connectorInstanceId: ofAnotherOrg })).status).toBe(404);
        expect((await start({ connectorInstanceId: first }, 'xero')).status).toBe(404);
        expect((await start({ connectorInstanceId: first }, 'jira', reader)).status).toBe(403);
        expect((await start({ connectorInstanceId: byHand.connectorInstanceId })).body).toMatchObject({ statusCode: 409, code: 'SIGN_IN_ACCOUNT_UNKNOWN' });

        const started = await start({ connectorInstanceId: first });
        expect(started.status).toBe(200);
        const state = new URL((started.body as { authorizeUrl: string }).authorizeUrl).searchParams.get('state')!;
        vendorAnswers(VENDORS.jira, 2, 'b-1');
        const popup = await request(server)
          .get('/connectors/jira/oauth/callback')
          .query({ code: 'c', state, connectorInstanceId: byHand.connectorInstanceId })
          .set('Cookie', (started.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; '));
        const payload = JSON.parse(/postMessage\((\{.*?\}), "/.exec(popup.text)![1]) as Record<string, unknown>;
        expect(payload).toMatchObject({ type: 'jira-oauth', ok: false, code: 'SIGN_IN_OTHER_ACCOUNT', account: 'Site A', message: expect.stringContaining('Site A') as string });
        expect(popup.text).not.toContain('Jira connected');
        expect(await stored(first, organization)).toMatchObject({ token: 'a-1' });
      } finally {
        await deleteBootstrappedUser(ds, manager);
        await deleteBootstrappedUser(ds, reader);
        await remove();
      }
    });
  });

  it('the same account in two organizations gives two connections that do not share a secret', async () => {
    const { organization, remove } = await otherOrg();
    try {
      const here = await connect(VENDORS.zendesk, 1, 'here');
      const there = await connect(VENDORS.zendesk, 1, 'there', organization);
      expect(there).not.toBe(here);
      expect(await stored(here)).toMatchObject({ token: 'here', ref: { isActive: true } });
      expect(await stored(there, organization)).toMatchObject({ token: 'there', ref: { isActive: true } });
    } finally {
      await remove();
    }
  });

  it('two reconnects of one account at the same time both succeed and leave one connection', async () => {
    const { organization, remove } = await otherOrg();
    try {
      const ids = await Promise.all([connect(VENDORS.slack, 1, 'same', organization), connect(VENDORS.slack, 1, 'same', organization), connect(VENDORS.slack, 1, 'same', organization)]);
      expect(new Set(ids).size).toBe(1);
      expect(await ds.getRepository(ConnectorInstance).countBy({ organizationId: organization })).toBe(1);
      expect(await ds.getRepository(SecretRef).countBy({ organizationId: organization, isActive: true })).toBe(1);
    } finally {
      await remove();
    }
  });

  describe('connections made before the account id was stored', () => {
    async function old(vendor: string, authType: ConnectorAuthTypeENUM, name: string, secretName: string, metadata: Record<string, unknown>, organization: string) {
      const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor });
      const refs = ds.getRepository(SecretRef);
      const path = `old/${randomUUID()}`;
      vault.set(path, JSON.stringify({ accessToken: 'old' }));
      const existing = await refs.findOneBy({ organizationId: organization, name: secretName });
      const ref = existing ?? (await refs.save(refs.create({ organizationId: organization, name: secretName, kind: 'GENERIC' as never, madeFor: SecretMadeForENUM.OAUTH, vaultPath: path, isActive: true })));
      const instances = ds.getRepository(ConnectorInstance);
      return instances.save(instances.create({ organizationId: organization, connectorId, name, secretRefId: ref.secretRefId, authType, enabled: true, metadata }));
    }

    it('are recognised by the id of the vendor that they do have', async () => {
      const { organization, remove } = await otherOrg();
      try {
        const { connectorInstanceId } = await old('notion', ConnectorAuthTypeENUM.NOTION_OAUTH2, 'Docs', 'Notion OAuth — Same name', { workspaceId: uuid(2), workspaceName: 'Same name' }, organization);
        const first = await connect(VENDORS.notion, 1, 'a-1', organization);
        expect(first).not.toBe(connectorInstanceId);
        expect(await stored(connectorInstanceId, organization)).toMatchObject({ token: 'old', ref: { isActive: true } });

        expect(await connect(VENDORS.notion, 2, 'b-1', organization)).toBe(connectorInstanceId);
        expect(await stored(connectorInstanceId, organization)).toMatchObject({ token: 'b-1', instance: { name: 'Docs' } });
        expect(await ds.getRepository(SecretRef).countBy({ organizationId: organization, isActive: true })).toBe(2);
      } finally {
        await remove();
      }
    });

    it.each([
      ['airtable', ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, 'Airtable — OAuth2', (org: string) => `Airtable OAuth — ${org.slice(0, 8)}`],
      ['intercom', ConnectorAuthTypeENUM.INTERCOM_OAUTH2, 'Intercom', () => 'Intercom OAuth'],
      ['m365', ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, 'Microsoft 365', (org: string) => `Microsoft 365 OAuth — ${org}`],
      ['linear', ConnectorAuthTypeENUM.LINEAR_OAUTH2, 'Linear — Same name', () => 'Linear OAuth — Same name'],
      ['google', ConnectorAuthTypeENUM.GOOGLE_OAUTH2, 'Google — same@example.com', () => 'Google OAuth — same@example.com'],
      ['pinterest', ConnectorAuthTypeENUM.PINTEREST_OAUTH2, 'Pinterest — same_name', () => 'Pinterest OAuth — same_name'],
    ] as const)('%s: are left alone when the account is unknown', async (key, authType, name, secretName) => {
      const { organization, remove } = await otherOrg();
      try {
        const { connectorInstanceId } = await old(key, authType, name, secretName(organization), {}, organization);
        const fresh = await connect(VENDORS[key], 1, 'new', organization);
        expect(fresh).not.toBe(connectorInstanceId);
        expect(await stored(connectorInstanceId, organization)).toMatchObject({ token: 'old', ref: { isActive: true }, instance: { name } });
        expect(await stored(fresh, organization)).toMatchObject({ token: 'new' });
      } finally {
        await remove();
      }
    });
  });

  it('a connection that got other credentials by hand is no longer the connection of the first account', async () => {
    const { organization, remove } = await otherOrg();
    try {
      const first = await connect(VENDORS.m365, 1, 'a-1', organization);
      await app.get(ConnectorInstanceService).update(organization, first, { credsJson: { tenantId: randomUUID(), clientId: randomUUID(), accessToken: 'token of another account', refreshToken: 'refresh' } }, actor);

      const again = await connect(VENDORS.m365, 1, 'a-2', organization);
      expect(again).not.toBe(first);
      expect(await stored(first, organization)).toMatchObject({ token: 'token of another account', ref: { isActive: true } });
    } finally {
      await remove();
    }
  });
});
