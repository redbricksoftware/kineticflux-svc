import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { ConnectorInstance, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { ZendeskOauthService } from '../../src/connectors/services/zendeskOauth.service.js';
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
 *   - intercom — CONSTANT name (`Intercom OAuth` / `Intercom`), the worst case;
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
  return {
    write: jest.fn().mockResolvedValue(undefined),
    read: jest.fn().mockResolvedValue('value'),
    delete: jest.fn().mockResolvedValue(undefined),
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

  it('intercom (CONSTANT name — worst case): reconnect succeeds and leaves EXACTLY ONE active secret_ref', async () => {
    const svc = app.get(IntercomOauthService);
    const orgId = fixture.org.organizationId;
    const userId = randomUUID();
    const secretName = `Intercom OAuth`;
    stubTokenFetch({ access_token: 'intercom-token-1', token_type: 'bearer' });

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
});
