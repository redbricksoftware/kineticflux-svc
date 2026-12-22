import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { ZendeskOauthService } from '../../src/connectors/services/zendeskOauth.service.js';
import { SlackOauthService } from '../../src/connectors/services/slackOauth.service.js';
import { ConnectorInstanceInternalService } from '../../src/connectors/internal/connectorInstanceInternal.service.js';
import { AirtableOauthService } from '../../src/connectors/services/airtableOauth.service.js';
import { LinearOauthService } from '../../src/connectors/services/linearOauth.service.js';
import { IntercomOauthService } from '../../src/connectors/services/intercomOauth.service.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';

/**
 * OAuth reconnect e2e — SVC-BUG-244 (+ BUG-245).
 *
 * Reconnecting an already-connected account used to 500: the OAuth callback
 * minted the SecretRef under a DETERMINISTIC name via a plain create(), so the
 * SECOND connect collided on the partial unique index
 * `UQ_secret_refs_org_name (organizationId, name) WHERE isActive=true`. v1 does
 * NOT auto-refresh tokens, so reconnect is the ONLY recovery path after a
 * revoked/expired token — the 500 stranded the account permanently.
 *
 * This suite drives the REAL callback (state mint → verify → token exchange →
 * SecretRef reissue → ConnectorInstance upsert) against the REAL Postgres test
 * DB, so the actual partial unique index enforces the invariant. Two
 * representative vendors:
 *   - zendesk — subdomain-scoped name, already had the instance-upsert branch
 *   - intercom — its token answer does not say which workspace it is for;
 *     also exercises the BUG-245 instance-upsert branch this change added.
 *
 * Vault is mocked (write/read only) so the suite needs just Postgres + Redis —
 * no Vault testcontainer. The org has no OrganizationVault row → Phase-1
 * create path (plaintext write goes to the mocked VaultClient).
 *
 * NOTE: requires a live Postgres test DB + Redis. It was authored where neither
 * was available in-worktree; run at land-time via
 *   npm run test:e2e:parallel -- --testPathPatterns=oauthReconnect
 */
function makeVaultMock() {
  const values = new Map<string, string>();
  return {
    write: jest.fn((path: string, value: string) => Promise.resolve(void values.set(path, value))),
    read: jest.fn((path: string) => Promise.resolve(values.get(path))),
    delete: jest.fn().mockResolvedValue(undefined),
    kvCurrentVersion: jest.fn().mockResolvedValue(1),
    kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
    writePolicy: jest.fn().mockResolvedValue(undefined),
    // Phase-2 methods — unused on the no-vault Phase-1 path, present defensively.
    transitEncrypt: jest.fn().mockResolvedValue('vault:v1:ct'),
    transitDecrypt: jest.fn().mockResolvedValue(Buffer.from('stub')),
    tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'child' }),
    kvWriteVersion: jest.fn().mockResolvedValue({ version: 1 }),
    kvReadVersion: jest.fn().mockResolvedValue({ value: 'ct', version: 1 }),
    kvRollback: jest.fn().mockResolvedValue(undefined),
  };
}

const OAUTH_ENV: Record<string, string> = {
  ZENDESK_OAUTH_CLIENT_ID: 'zendesk-client-id',
  ZENDESK_OAUTH_CLIENT_SECRET: 'zendesk-client-secret',
  ZENDESK_OAUTH_STATE_SECRET: 'z'.repeat(64),
  ZENDESK_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/zendesk/oauth/callback',
  AIRTABLE_OAUTH_CLIENT_ID: 'airtable-client-id',
  AIRTABLE_OAUTH_CLIENT_SECRET: 'airtable-client-secret',
  AIRTABLE_OAUTH_STATE_SECRET: 'a'.repeat(64),
  AIRTABLE_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/airtable/oauth/callback',
  LINEAR_OAUTH_CLIENT_ID: 'linear-client-id',
  LINEAR_OAUTH_CLIENT_SECRET: 'linear-client-secret',
  LINEAR_OAUTH_STATE_SECRET: 'l'.repeat(64),
  LINEAR_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/linear/oauth/callback',
  SLACK_CLIENT_ID: 'slack-client-id',
  SLACK_CLIENT_SECRET: 'slack-client-secret',
  SLACK_OAUTH_STATE_SECRET: 's'.repeat(64),
  SLACK_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/slack/oauth/callback',
  INTERCOM_OAUTH_CLIENT_ID: 'intercom-client-id',
  INTERCOM_OAUTH_CLIENT_SECRET: 'intercom-client-secret',
  INTERCOM_OAUTH_STATE_SECRET: 'i'.repeat(64),
  INTERCOM_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/intercom/oauth/callback',
};

/** Minimal ok-Response stub returning `body` from .json(). */
function stubTokenFetch(body: Record<string, unknown>): jest.SpyInstance {
  return jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response);
}

describe('OAuth reconnect — no secret_refs partial-unique 500 (SVC-BUG-244/245 e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let fixture: SeededFixture;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(OAUTH_ENV)) process.env[k] = v;

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(makeVaultMock())
      .compile();

    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
    fixture = await seedOrgAndFlow(ds);
  });

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (ds && orgId) {
      // connector_instances RESTRICTs on secret_refs → delete instances first.
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await deleteSeededOrg(ds, orgId);
    }
    await app?.close();
    for (const k of Object.keys(OAUTH_ENV)) delete process.env[k];
  });

  afterEach(() => jest.restoreAllMocks());

  it('zendesk (subdomain-scoped name): reconnect succeeds and leaves EXACTLY ONE active secret_ref', async () => {
    const svc = app.get(ZendeskOauthService);
    const orgId = fixture.org.organizationId;
    const userId = randomUUID();
    const subdomain = 'acme';
    const secretName = `Zendesk OAuth — ${subdomain}`;
    stubTokenFetch({ access_token: 'zat-token-1', token_type: 'bearer', scope: 'read write' });

    // First connect.
    const state1 = new URL(svc.buildAuthorizeUrl(orgId, userId, subdomain)).searchParams.get('state')!;
    await svc.completeCallback('code-1', state1);

    // Reconnect (fresh state) — must NOT 500 on the partial unique index.
    const state2 = new URL(svc.buildAuthorizeUrl(orgId, userId, subdomain)).searchParams.get('state')!;
    await expect(svc.completeCallback('code-2', state2)).resolves.toEqual(expect.objectContaining({ subdomain }));

    const refs = await ds.getRepository(SecretRef).find({ where: { organizationId: orgId, name: secretName } });
    const active = refs.filter((r) => r.isActive);
    expect(active).toHaveLength(1); // invariant: exactly one active ref for (org, name)
    expect(refs.length).toBe(2); // prior ref retained, now inactive (audit)

    // Exactly one active ConnectorInstance for the account (updated in place, not duplicated).
    const instances = await ds.getRepository(ConnectorInstance).find({ where: { organizationId: orgId, name: `Zendesk — ${subdomain}` } });
    expect(instances).toHaveLength(1);
    expect(instances[0].secretRefId).toBe(active[0].secretRefId);
  });

  it('intercom (no name in the token answer): reconnect succeeds and leaves EXACTLY ONE active secret_ref', async () => {
    const svc = app.get(IntercomOauthService);
    const orgId = fixture.org.organizationId;
    const userId = randomUUID();
    const secretName = 'Intercom OAuth — ws1';
    // The token answer and the one of GET /me.
    stubTokenFetch({ access_token: 'intercom-token-1', token_type: 'bearer', app: { id_code: 'ws1' } });

    const state1 = new URL(svc.buildAuthorizeUrl(orgId, userId)).searchParams.get('state')!;
    await svc.completeCallback('code-1', state1);

    const state2 = new URL(svc.buildAuthorizeUrl(orgId, userId)).searchParams.get('state')!;
    await expect(svc.completeCallback('code-2', state2)).resolves.toBeDefined(); // reconnect must NOT 500

    const refs = await ds.getRepository(SecretRef).find({ where: { organizationId: orgId, name: secretName } });
    const active = refs.filter((r) => r.isActive);
    expect(active).toHaveLength(1);
    expect(refs.length).toBe(2);

    const instances = await ds.getRepository(ConnectorInstance).find({ where: { organizationId: orgId, name: `Intercom` } });
    expect(instances).toHaveLength(1);
    expect(instances[0].secretRefId).toBe(active[0].secretRefId);
  });

  /** The credentials that a run gets for this instance. */
  async function resolved(instance: ConnectorInstance) {
    return app.get(ConnectorInstanceInternalService).resolveCredentialsEnvelope(instance.connectorInstanceId, instance.organizationId);
  }

  it('svc-040-02: reconnecting a connection that was renamed updates that connection, and every other one on the same secret', async () => {
    const svc = app.get(ZendeskOauthService);
    const instances = ds.getRepository(ConnectorInstance);
    const orgId = fixture.org.organizationId;
    const connect = async (token: string) => {
      stubTokenFetch({ access_token: token, token_type: 'bearer', scope: 'read write' });
      const state = new URL(svc.buildAuthorizeUrl(orgId, randomUUID(), 'renamed')).searchParams.get('state')!;
      return (await svc.completeCallback('code', state)).connectorInstanceId;
    };

    const id = await connect('zat-1');
    await instances.update({ connectorInstanceId: id, organizationId: orgId }, { name: 'Support desk' });
    const first = await instances.findOneByOrFail({ connectorInstanceId: id, organizationId: orgId });
    // Another connector that borrows the same secret.
    const other = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'generic_http' });
    const borrower = await instances.save(
      instances.create({ organizationId: orgId, connectorId: other.connectorId, name: 'Zendesk over HTTP', secretRefId: first.secretRefId, authType: ConnectorAuthTypeENUM.BEARER, enabled: false, metadata: { own: 1 } }),
    );

    expect(await connect('zat-2')).toBe(id);

    const after = await instances.findOneByOrFail({ connectorInstanceId: id, organizationId: orgId });
    expect(after.name).toBe('Support desk');
    expect(await instances.countBy({ organizationId: orgId, connectorId: first.connectorId, name: 'Zendesk — renamed' })).toBe(0);
    expect(await resolved(after)).toMatchObject({ creds: { accessToken: 'zat-2' } });

    const borrowerAfter = await instances.findOneByOrFail({ connectorInstanceId: borrower.connectorInstanceId, organizationId: orgId });
    expect(borrowerAfter).toMatchObject({ secretRefId: after.secretRefId, authType: ConnectorAuthTypeENUM.BEARER, enabled: false, metadata: { own: 1 }, name: 'Zendesk over HTTP' });
  });

  it('svc-040-01: a run can use a Slack connection made with "Connect with Slack", also after a rename and a delete', async () => {
    const svc = app.get(SlackOauthService);
    const instances = ds.getRepository(ConnectorInstance);
    const orgId = fixture.org.organizationId;
    const connect = async (token: string) => {
      stubTokenFetch({ ok: true, access_token: token, team: { id: 'T1', name: 'Acme' }, bot_user_id: 'U1', scope: 'chat:write' });
      const state = new URL(svc.buildAuthorizeUrl(orgId, randomUUID())).searchParams.get('state')!;
      const { connectorInstanceId } = await svc.completeCallback('code', state);
      return instances.findOneByOrFail({ connectorInstanceId, organizationId: orgId });
    };

    const first = await connect('xoxb-1');
    expect(await resolved(first)).toMatchObject({ authType: ConnectorAuthTypeENUM.BOT_TOKEN, creds: { botToken: 'xoxb-1' } });

    await instances.update({ connectorInstanceId: first.connectorInstanceId, organizationId: orgId }, { name: 'Alerts' });
    const second = await connect('xoxb-2');
    expect(second).toMatchObject({ connectorInstanceId: first.connectorInstanceId, name: 'Alerts' });

    await instances.delete({ connectorInstanceId: second.connectorInstanceId, organizationId: orgId });
    const third = await connect('xoxb-3');
    expect(await resolved(third)).toMatchObject({ creds: { botToken: 'xoxb-3' } });
  });

  it.each([
    ['svc-032-02: Airtable', AirtableOauthService, 'https://airtable.com/oauth2/v1/token'],
    ['svc-038-03: Linear', LinearOauthService, 'https://api.linear.app/oauth/token'],
  ] as const)('%s: a run gets a working token after the first one expired, again and again', async (_name, Service, tokenUrl) => {
    const orgId = fixture.org.organizationId;
    let minted = 0;
    const redeemed: (string | null)[] = [];
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      if (input === 'https://api.airtable.com/v0/meta/whoami') return Promise.resolve(new Response(JSON.stringify({ id: 'usr1' })));
      if (input === 'https://api.linear.app/graphql') return Promise.resolve(new Response(JSON.stringify({ data: { organization: { id: 'org-1', name: 'Acme', projectStatuses: [] } } }), { headers: { 'content-type': 'application/json' } }));
      if (input !== tokenUrl) return Promise.reject(new Error('no network in this test'));
      const body = new URLSearchParams(init!.body as string);
      redeemed.push(body.get('refresh_token'));
      minted += 1;
      return Promise.resolve(new Response(JSON.stringify({ access_token: `access-${minted}`, refresh_token: `refresh-${minted}`, expires_in: 3600 })));
    });
    const svc = app.get<AirtableOauthService | LinearOauthService>(Service);
    const state = new URL(await svc.buildAuthorizeUrl(orgId, randomUUID())).searchParams.get('state')!;
    const { connectorInstanceId } = await svc.completeCallback('code', state);
    const instance = await ds.getRepository(ConnectorInstance).findOneByOrFail({ connectorInstanceId, organizationId: orgId });

    const start = Date.now();
    const clock = jest.spyOn(Date, 'now');
    for (const [afterMinutes, token] of [
      [0, 'access-1'],
      [61, 'access-2'],
      [62, 'access-2'],
      [130, 'access-3'],
    ] as const) {
      clock.mockReturnValue(start + afterMinutes * 60_000);
      expect((await resolved(instance)).creds).toEqual({ accessToken: token });
    }
    expect(redeemed).toEqual([null, 'refresh-1', 'refresh-2']);
  });
});
