import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { GustoOauthService } from './gustoOauth.service.js';
import { GustoTokenService } from './gustoToken.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const COMPANY_UUID = 'c0ffee00-dead-4bee-8fee-0123456789ab';

const ENV_KEYS = ['GUSTO_CLIENT_ID', 'GUSTO_CLIENT_SECRET', 'GUSTO_OAUTH_STATE_SECRET', 'GUSTO_OAUTH_REDIRECT_URI'] as const;
const ALL_ENV_KEYS = [...ENV_KEYS, 'GUSTO_ENVIRONMENT'] as const;

const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ALL_ENV_KEYS)[number], string>> = {}) {
  for (const k of ALL_ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.GUSTO_CLIENT_ID = overrides.GUSTO_CLIENT_ID ?? 'gusto-client-id';
  process.env.GUSTO_CLIENT_SECRET = overrides.GUSTO_CLIENT_SECRET ?? 'gusto-client-secret';
  process.env.GUSTO_OAUTH_STATE_SECRET = overrides.GUSTO_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.GUSTO_OAUTH_REDIRECT_URI = overrides.GUSTO_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/gusto/oauth/callback';
  if (overrides.GUSTO_ENVIRONMENT === undefined) delete process.env.GUSTO_ENVIRONMENT;
  else process.env.GUSTO_ENVIRONMENT = overrides.GUSTO_ENVIRONMENT;
}

function restoreEnv() {
  for (const k of ALL_ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

/** Minimal fetch response — only `ok`, `status` and `json` are read by the code under test. */
type FetchStubResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): jest.Mock<Promise<Response>, Parameters<typeof fetch>> {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  for (const r of responses) fn.mockResolvedValueOnce({ status: 200, ...r } as unknown as Response);
  global.fetch = fn;
  return fn;
}
const ORIGINAL_FETCH = global.fetch;

function build() {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'gusto' }),
  } as unknown as Repository<Connector>;

  const instanceCreate = jest.fn((d: Partial<ConnectorInstance>) => ({
    ...d,
    connectorInstanceId: 'new-instance-id',
  }));
  const instanceWrite = {
    findOne: jest.fn().mockResolvedValue(null),
    create: instanceCreate,
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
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

  const secretRefCreate = fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: 'Gusto OAuth' });
  const secretRefService = { reissueActive: secretRefCreate } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = { set: jest.fn().mockResolvedValue('OK') };

  // The REAL token service — its own fetch calls are what `stubFetch` feeds, so
  // the exchange/refresh wire shape is exercised rather than mocked away.
  const gustoToken = new GustoTokenService();

  const svc = new GustoOauthService(connectorRead, secretRefService, events, gustoToken, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, instanceCreate, secretRefCreate, events, redis, gustoToken };
}

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.GUSTO_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`gusto.${body}`).digest('hex');
  return `${body}.${sig}`;
}

/** The two responses a happy-path callback consumes: token exchange, then token_info. */
function stubHappyPath(): jest.Mock<Promise<Response>, Parameters<typeof fetch>> {
  return stubFetch(
    { ok: true, json: () => Promise.resolve({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 7200 }) },
    { ok: true, json: () => Promise.resolve({ resource: { type: 'Company', uuid: COMPANY_UUID }, scope: 'employees:read payrolls:read' }) },
  );
}

describe('GustoOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    restoreEnv();
    global.fetch = ORIGINAL_FETCH;
  });

  // ─── isConfigured ──────────────────────────────────────────────────────────

  describe('isConfigured', () => {
    it('returns true when all four required env vars are set', () => {
      expect(build().svc.isConfigured()).toBe(true);
    });

    it.each(ENV_KEYS)('returns false when %s is missing', (key) => {
      delete process.env[key];
      expect(build().svc.isConfigured()).toBe(false);
    });

    // GUSTO_ENVIRONMENT defaults, so it must NOT gate the Connect button.
    it('stays configured when GUSTO_ENVIRONMENT is unset', () => {
      delete process.env.GUSTO_ENVIRONMENT;
      expect(build().svc.isConfigured()).toBe(true);
    });
  });

  // ─── buildAuthorizeUrl ─────────────────────────────────────────────────────

  describe('buildAuthorizeUrl', () => {
    it('points at the production authorize endpoint by default', () => {
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url.startsWith('https://api.gusto.com/oauth/authorize?')).toBe(true);
    });

    it('points at the demo host when GUSTO_ENVIRONMENT=demo', () => {
      setEnv({ GUSTO_ENVIRONMENT: 'demo' });
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url.startsWith('https://api.gusto-demo.com/oauth/authorize?')).toBe(true);
    });

    // A typo must never silently point production data at the demo API.
    it('falls back to production for an unrecognised GUSTO_ENVIRONMENT', () => {
      setEnv({ GUSTO_ENVIRONMENT: 'staging' });
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url.startsWith('https://api.gusto.com/')).toBe(true);
    });

    it('includes the required OAuth params', () => {
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('gusto-client-id');
      expect(url.searchParams.get('redirect_uri')).toContain('gusto/oauth/callback');
      expect(url.searchParams.get('state')).toBeTruthy();
    });

    it('never puts the client secret in the authorize URL', () => {
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url).not.toContain('gusto-client-secret');
    });

    it('throws ServiceUnavailableException when not configured', () => {
      for (const k of ENV_KEYS) delete process.env[k];
      expect(() => build().svc.buildAuthorizeUrl(ORG, USER)).toThrow(ServiceUnavailableException);
    });
  });

  // ─── completeCallback — state validation ───────────────────────────────────

  describe('completeCallback — state validation', () => {
    it('rejects a missing state', async () => {
      await expect(build().svc.completeCallback('some-code', '')).rejects.toThrow(BadRequestException);
    });

    it('rejects a tampered state signature', async () => {
      const { svc } = build();
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }) + 'tampered')).rejects.toThrow(BadRequestException);
    });

    it('rejects an expired state', async () => {
      const { svc } = build();
      const expired = mintState({ organizationId: ORG, userId: USER, expiresAt: Date.now() - 1000 });
      await expect(svc.completeCallback('code', expired)).rejects.toThrow(BadRequestException);
    });

    it('rejects a replayed state before ANY network I/O', async () => {
      const { svc, redis } = build();
      redis.set.mockResolvedValue(null); // NX claim failed → nonce already consumed
      const fetchSpy = stubFetch();

      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'OAUTH_STATE_REPLAYED' },
      });
      // Ordering invariant: the nonce claim gates the code exchange, so a replay
      // can never burn a real authorization code.
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('claims the nonce under a gusto-scoped Redis key', async () => {
      const { svc, redis } = build();
      stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));
      const [key, , , , mode] = redis.set.mock.calls[0] as [string, string, string, number, string];
      expect(key).toMatch(/^kf:oauth:gusto:state:/);
      expect(mode).toBe('NX');
    });
  });

  // ─── completeCallback — code exchange ──────────────────────────────────────

  describe('completeCallback — code exchange', () => {
    it('posts the code to the environment-matched token endpoint with body credentials', async () => {
      const { svc } = build();
      const fetchSpy = stubHappyPath();
      await svc.completeCallback('the-code', mintState({ organizationId: ORG, userId: USER }));

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.gusto.com/oauth/token');
      const body = new URLSearchParams(init.body as string);
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('the-code');
      expect(body.get('client_id')).toBe('gusto-client-id');
      expect(body.get('client_secret')).toBe('gusto-client-secret');
      expect(body.get('redirect_uri')).toContain('gusto/oauth/callback');
    });

    it('surfaces a re-authorize message (not the vendor text) on a 400', async () => {
      const { svc } = build();
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'invalid_grant', error_description: 'internal detail leak' }),
      });
      await expect(svc.completeCallback('bad-code', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(/must be re-authorized/i);
    });

    // Gusto invalidates the submitted refresh token on redemption, so a response
    // with no replacement means the connection is dead — failing here is the
    // only honest outcome.
    it('fails when the token response carries no refresh_token', async () => {
      const { svc } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-only', expires_in: 7200 }) });
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(/refresh_token/i);
    });
  });

  // ─── completeCallback — company discovery ─────────────────────────────────

  describe('completeCallback — company discovery', () => {
    it('reads GET /v1/token_info with the fresh bearer and the pinned API version', async () => {
      const { svc } = build();
      const fetchSpy = stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      const [url, init] = fetchSpy.mock.calls[1] as [string, RequestInit];
      expect(url).toBe('https://api.gusto.com/v1/token_info');
      const headers = init.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer at-1');
      expect(headers['X-Gusto-API-Version']).toBe('2026-12-01');
    });

    it('fails with GUSTO_OAUTH_NO_COMPANY when token_info carries no resource uuid', async () => {
      const { svc } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) }, { ok: true, json: () => Promise.resolve({ resource: {} }) });
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'GUSTO_OAUTH_NO_COMPANY' },
      });
    });

    it('fails with GUSTO_OAUTH_TOKEN_INFO_FAILED on a non-2xx', async () => {
      const { svc } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) }, { ok: false, status: 500, json: () => Promise.resolve({}) });
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'GUSTO_OAUTH_TOKEN_INFO_FAILED' },
      });
    });
  });

  // ─── completeCallback — persistence ────────────────────────────────────────

  describe('completeCallback — persistence', () => {
    it('stores both tokens plus an expiry marker in the secret, and only non-secrets in metadata', async () => {
      const { svc, secretRefCreate, instanceCreate } = build();
      const before = Date.now();
      const result = await (async () => {
        stubHappyPath();
        return svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));
      })();

      expect(result).toEqual({ connectorInstanceId: 'new-instance-id' });

      const secretValue = JSON.parse(secretRefCreate.mock.calls[0][1].value) as Record<string, unknown>;
      expect(secretValue.accessToken).toBe('at-1');
      expect(secretValue.refreshToken).toBe('rt-1');
      // The expiry marker is what lets the resolve path's gate avoid burning the
      // single-use refresh token on the very first run.
      expect(typeof secretValue.accessTokenExpiresAt).toBe('number');
      expect(secretValue.accessTokenExpiresAt as number).toBeGreaterThanOrEqual(before + 7200 * 1000 - 5_000);

      const created = instanceCreate.mock.calls[0]?.[0] as { authType: string; metadata: Record<string, unknown> };
      expect(created.authType).toBe(ConnectorAuthTypeENUM.GUSTO_OAUTH2);
      expect(created.metadata).toEqual({
        companyUuid: COMPANY_UUID,
        environment: 'production',
        grantedScope: 'employees:read payrolls:read',
        oauthAccountId: COMPANY_UUID,
      });
    });

    // The whole point of withholding secrets from metadata: instance.metadata is
    // returned by non-secret-bearing read paths.
    it('never puts a token or the client secret in instance metadata', async () => {
      const { svc, instanceCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      const serialised = JSON.stringify(metadata);
      expect(serialised).not.toContain('at-1');
      expect(serialised).not.toContain('rt-1');
      expect(serialised).not.toContain('gusto-client-secret');
    });

    it('records the demo environment on the instance so the runner targets the right host', async () => {
      setEnv({ GUSTO_ENVIRONMENT: 'demo' });
      const { svc, instanceCreate } = build();
      const fetchSpy = stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      expect((fetchSpy.mock.calls[0] as [string])[0]).toBe('https://api.gusto-demo.com/oauth/token');
      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata.environment).toBe('demo');
    });

    it('fails when the gusto connector row has not been seeded', async () => {
      const { svc, connectorRead } = build();
      (connectorRead.findOne as jest.Mock).mockResolvedValue(null);
      stubHappyPath();
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'GUSTO_CONNECTOR_NOT_SEEDED' },
      });
    });
  });
});
