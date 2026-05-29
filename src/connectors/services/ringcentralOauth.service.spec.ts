import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import { RingcentralOauthService } from './ringcentralOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RC_ACCOUNT_ID = '12345678';
const RC_EXTENSION_ID = '987654321';

const ENV_KEYS = [
  'RINGCENTRAL_OAUTH_CLIENT_ID',
  'RINGCENTRAL_OAUTH_CLIENT_SECRET',
  'RINGCENTRAL_OAUTH_STATE_SECRET',
  'RINGCENTRAL_OAUTH_REDIRECT_URI',
] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.RINGCENTRAL_OAUTH_CLIENT_ID = overrides.RINGCENTRAL_OAUTH_CLIENT_ID ?? 'rc-client-id';
  process.env.RINGCENTRAL_OAUTH_CLIENT_SECRET = overrides.RINGCENTRAL_OAUTH_CLIENT_SECRET ?? 'rc-client-secret';
  process.env.RINGCENTRAL_OAUTH_STATE_SECRET = overrides.RINGCENTRAL_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.RINGCENTRAL_OAUTH_REDIRECT_URI =
    overrides.RINGCENTRAL_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/ringcentral/oauth/callback';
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
    create: jest
      .fn()
      .mockImplementation((d: Partial<ConnectorInstance>) => ({
        ...d,
        connectorInstanceId: 'new-rc-instance-id',
      })),
    save: jest
      .fn()
      .mockImplementation((e: ConnectorInstance) =>
        Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-rc-instance-id' }),
      ),
  } as unknown as Repository<ConnectorInstance>;

  const secretRefRead = {} as Repository<SecretRef>;

  const secretRefService = {
    create: jest.fn().mockResolvedValue({ secretRefId: 'new-secret-id' }),
  } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new RingcentralOauthService(
    connectorRead,
    instanceWrite,
    secretRefRead,
    secretRefService,
    events,
    redis as never,
  );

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

describe('RingcentralOauthService — handleCallback — state verification', () => {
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
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    return `${body}.${sig}`;
  }

  it('rejects missing state', async () => {
    const { svc } = build();
    await expect(svc.handleCallback('code', '')).rejects.toThrow(BadRequestException);
  });

  it('rejects tampered state (wrong HMAC)', async () => {
    const { svc } = build();
    const state = makeState(ORG, USER, 'production', 'WRONG_SECRET'.padEnd(64, 'x'));
    await expect(svc.handleCallback('code', state)).rejects.toThrow(BadRequestException);
  });

  it('rejects replayed state (Redis returns null on second claim)', async () => {
    const { svc, redis } = build();
    redis.set.mockResolvedValue(null); // Nonce already claimed
    const state = makeState(ORG, USER, 'production', 'a'.repeat(64));
    await expect(svc.handleCallback('code', state)).rejects.toThrow(BadRequestException);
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
    const sig = createHmac('sha256', 'a'.repeat(64)).update(body).digest('hex');
    const state = `${body}.${sig}`;

    const { svc } = build();
    await expect(svc.handleCallback('code', state)).rejects.toThrow(BadRequestException);
  });
});

describe('RingcentralOauthService — handleCallback — token exchange failure', () => {
  beforeEach(() => {
    setEnv();
    jest.spyOn(global, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({ error: 'invalid_grant', error_description: 'Code expired or already used.' }),
        { status: 400 },
      ),
    );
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

    await expect(svc.handleCallback('auth-code', state)).rejects.toThrow(BadRequestException);
  });
});

describe('RingcentralOauthService — handleCallback — identity discovery', () => {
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
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: RC_EXTENSION_ID, account: { id: RC_ACCOUNT_ID } }),
          { status: 200 },
        ),
      );

    const { svc } = build();
    const urlStr = svc.buildAuthorizeUrl(ORG, USER, 'production');
    const parsed = new URL(urlStr);
    const state = parsed.searchParams.get('state')!;

    const result = await svc.handleCallback('code', state);
    expect(result.connectorInstanceId).toBeTruthy();
    fetchMock.mockRestore();
  });
});
