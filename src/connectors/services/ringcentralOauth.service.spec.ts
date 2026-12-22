import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { RingcentralOauthService } from './ringcentralOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RC_ACCOUNT_ID = '12345678';
const RC_EXTENSION_ID = '987654321';

const ENV_KEYS = ['RINGCENTRAL_OAUTH_CLIENT_ID', 'RINGCENTRAL_OAUTH_CLIENT_SECRET', 'RINGCENTRAL_OAUTH_STATE_SECRET', 'RINGCENTRAL_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.RINGCENTRAL_OAUTH_CLIENT_ID = overrides.RINGCENTRAL_OAUTH_CLIENT_ID ?? 'rc-client-id';
  process.env.RINGCENTRAL_OAUTH_CLIENT_SECRET = overrides.RINGCENTRAL_OAUTH_CLIENT_SECRET ?? 'rc-client-secret';
  process.env.RINGCENTRAL_OAUTH_STATE_SECRET = overrides.RINGCENTRAL_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.RINGCENTRAL_OAUTH_REDIRECT_URI = overrides.RINGCENTRAL_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/ringcentral/oauth/callback';
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

function build() {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'ringcentral' }),
  } as unknown as Repository<Connector>;

  const instanceWrite = {
    findOne: jest.fn().mockResolvedValue(null), // default: no existing instance (create path)
    create: jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({
      ...d,
      connectorInstanceId: 'new-rc-instance-id',
    })),
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-rc-instance-id' })),
    // SVC-BUG-244 WS-E follow-up: reissue + repoint now run in ONE txn on the instance
    // repo's EntityManager; delegate the em ops to the same findOne/create/save jest.fns.
    manager: {
      transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) =>
        cb({
          find: () => Promise.resolve([]),
          findOne: (_t: unknown, opts: FindOneOptions<ConnectorInstance>) => instanceWrite.findOne(opts),
          create: (_t: unknown, obj: Partial<ConnectorInstance>) => instanceWrite.create(obj),
          save: (e: ConnectorInstance) => instanceWrite.save(e),
        }),
      ),
    },
  } as unknown as Repository<ConnectorInstance>;

  const secretRefService = {
    // OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id' }),
  } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new RingcentralOauthService(connectorRead, secretRefService, events, redis as unknown as Redis);

  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

describe('RingcentralOauthService — buildAuthorizeUrl', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  it('throws ServiceUnavailableException when env vars missing', () => {
    delete process.env.RINGCENTRAL_OAUTH_CLIENT_ID;
    const { svc } = build();
    expect(() => svc.buildAuthorizeUrl(ORG, USER, 'production')).toThrow(ServiceUnavailableException);
  });

  it('returns sandbox authorize URL when environment=sandbox', () => {
    const { svc } = build();
    const url = svc.buildAuthorizeUrl(ORG, USER, 'sandbox');
    expect(url).toContain('platform.devtest.ringcentral.com');
    expect(url).toContain('/restapi/oauth/authorize');
    expect(url).toContain('response_type=code');
    expect(url).toContain('client_id=rc-client-id');
    expect(url).toContain('scope=');
    expect(url).toContain('state=');
  });

  it('returns production authorize URL when environment=production', () => {
    const { svc } = build();
    const url = svc.buildAuthorizeUrl(ORG, USER, 'production');
    expect(url).toContain('platform.ringcentral.com');
    expect(url).not.toContain('devtest');
  });

  it('state param is base64url.hmac format', () => {
    const { svc } = build();
    const url = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const parsed = new URL(url);
    const state = parsed.searchParams.get('state')!;
    expect(state).toBeTruthy();
    const parts = state.split('.');
    expect(parts.length).toBe(2);
  });
});

describe('RingcentralOauthService — completeCallback — state verification', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  function makeState(orgId: string, userId: string, environment: 'sandbox' | 'production', secret: string): string {
    const nonce = 'deadbeefdeadbeef1234567890123456';
    const payload = {
      organizationId: orgId,
      userId,
      environment,
      nonce,
      expiresAt: Date.now() + 9 * 60 * 1000,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', secret).update(`ringcentral.${body}`).digest('hex');
    return `${body}.${sig}`;
  }

  it('rejects missing state', async () => {
    const { svc } = build();
    await expect(svc.completeCallback('code', '')).rejects.toThrow(BadRequestException);
  });

  it('rejects tampered state (wrong HMAC)', async () => {
    const { svc } = build();
    const state = makeState(ORG, USER, 'production', 'WRONG_SECRET'.padEnd(64, 'x'));
    await expect(svc.completeCallback('code', state)).rejects.toThrow(BadRequestException);
  });

  it('rejects replayed state (Redis returns null on second claim)', async () => {
    const { svc, redis } = build();
    redis.set.mockResolvedValue(null); // Nonce already claimed
    const state = makeState(ORG, USER, 'production', 'a'.repeat(64));
    await expect(svc.completeCallback('code', state)).rejects.toThrow(BadRequestException);
  });

  it('rejects expired state', async () => {
    const nonce = 'deadbeef1234567890123456deadbeef';
    const payload = {
      organizationId: ORG,
      userId: USER,
      environment: 'production' as const,
      nonce,
      expiresAt: Date.now() - 1, // already expired
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', 'a'.repeat(64)).update(`ringcentral.${body}`).digest('hex');
    const state = `${body}.${sig}`;

    const { svc } = build();
    await expect(svc.completeCallback('code', state)).rejects.toThrow(BadRequestException);
  });
});

describe('RingcentralOauthService — completeCallback — token exchange failure', () => {
  beforeEach(() => {
    setEnv();
    jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Code expired or already used.' }), { status: 400 })));
  });

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('throws BadRequestException when token exchange returns non-OK', async () => {
    // We need a valid state to get past verification
    const { svc } = build();
    // Use a good state, make the fetch fail on token endpoint
    const url = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const parsed = new URL(url);
    const state = parsed.searchParams.get('state')!;

    await expect(svc.completeCallback('auth-code', state)).rejects.toThrow(BadRequestException);
  });

  it('throws a fixed safe message — never relays error_description to the browser (XC-oauth-F2)', async () => {
    // IdP returns HTTP 200 with error + error_description in the JSON body.
    // The thrown exception message must be the fixed safe literal, not the
    // IdP-supplied error_description, so it cannot appear in the postMessage
    // payload rendered in the OAuth close page.
    jest.restoreAllMocks();
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'access_denied', error_description: 'internal-idp-detail: secret=shpss_test' }), { status: 200 }));

    const { svc } = build();
    const url = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const state = new URL(url).searchParams.get('state')!;

    const err = await svc.completeCallback('code', state).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    const resp = (err as BadRequestException).getResponse() as Record<string, unknown>;
    expect(resp.code).toBe('RINGCENTRAL_OAUTH_EXCHANGE_FAILED');
    // Safe literal — must NOT contain the IdP's error_description.
    expect(resp.message).toBe('RingCentral OAuth failed. Ensure you granted all requested permissions and try again.');
    expect(resp.message).not.toContain('internal-idp-detail');
    expect(resp.message).not.toContain('secret=');
  });
});

describe('RingcentralOauthService — completeCallback — identity discovery', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('returns connectorInstanceId on success', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'access-123',
            refresh_token: 'refresh-456',
            scope: 'ReadAccounts ReadCallLog',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: RC_EXTENSION_ID, account: { id: RC_ACCOUNT_ID } }), { status: 200 }));

    const { svc } = build();
    const urlStr = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const parsed = new URL(urlStr);
    const state = parsed.searchParams.get('state')!;

    const result = await svc.completeCallback('code', state);
    expect(result.connectorInstanceId).toBeTruthy();
    fetchMock.mockRestore();
  });

  it('throws RINGCENTRAL_OAUTH_IDENTITY_FAILED when /extension/~ returns missing account.id (svc-14-F6)', async () => {
    // Extension returns id but account.id is absent — must be a hard failure,
    // not silently defaulted to '' which would create an unusable instance.
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'access-123',
            refresh_token: 'refresh-456',
            scope: 'ReadAccounts ReadCallLog',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: RC_EXTENSION_ID /* account field absent */ }), { status: 200 }));

    const { svc } = build();
    const urlStr = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const parsed = new URL(urlStr);
    const state = parsed.searchParams.get('state')!;

    await expect(svc.completeCallback('code', state)).rejects.toMatchObject({
      response: { code: 'RINGCENTRAL_OAUTH_IDENTITY_FAILED' },
    });
  });
});
