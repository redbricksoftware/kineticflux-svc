import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { SquareOauthService } from './squareOauth.service.js';
import { SquareTokenService, parseSquareExpiresAt } from './squareToken.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const MERCHANT_ID = 'MLTESTMERCHANT1';

const ENV_KEYS = ['SQUARE_CLIENT_ID', 'SQUARE_CLIENT_SECRET', 'SQUARE_OAUTH_STATE_SECRET', 'SQUARE_OAUTH_REDIRECT_URI'] as const;
const ALL_ENV_KEYS = [...ENV_KEYS, 'SQUARE_ENVIRONMENT'] as const;

const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ALL_ENV_KEYS)[number], string>> = {}) {
  for (const k of ALL_ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.SQUARE_CLIENT_ID = overrides.SQUARE_CLIENT_ID ?? 'square-app-id';
  process.env.SQUARE_CLIENT_SECRET = overrides.SQUARE_CLIENT_SECRET ?? 'square-app-secret';
  process.env.SQUARE_OAUTH_STATE_SECRET = overrides.SQUARE_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.SQUARE_OAUTH_REDIRECT_URI = overrides.SQUARE_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/square/oauth/callback';
  if (overrides.SQUARE_ENVIRONMENT === undefined) delete process.env.SQUARE_ENVIRONMENT;
  else process.env.SQUARE_ENVIRONMENT = overrides.SQUARE_ENVIRONMENT;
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'square' }),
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

  const secretRefCreate = fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: 'Square OAuth' });
  const secretRefService = { reissueActive: secretRefCreate } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = { set: jest.fn().mockResolvedValue('OK') };

  // The REAL token service — its own fetch calls are what `stubFetch` feeds, so
  // the exchange wire shape is exercised rather than mocked away.
  const squareToken = new SquareTokenService();

  const svc = new SquareOauthService(connectorRead, secretRefService, events, squareToken, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, instanceCreate, secretRefCreate, events, redis, squareToken };
}

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.SQUARE_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`square.${body}`).digest('hex');
  return `${body}.${sig}`;
}

/** The two responses a happy-path callback consumes: token exchange, then locations. */
function stubHappyPath(expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()): jest.Mock<Promise<Response>, Parameters<typeof fetch>> {
  return stubFetch(
    {
      ok: true,
      json: () => Promise.resolve({ access_token: 'at-1', refresh_token: 'rt-1', merchant_id: MERCHANT_ID, expires_at: expiresAt }),
    },
    { ok: true, json: () => Promise.resolve({ locations: [{ id: 'L-PRIMARY', name: 'Main Street' }] }) },
  );
}

describe('SquareOauthService', () => {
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

    // SQUARE_ENVIRONMENT defaults, so it must NOT gate the Connect button.
    it('stays configured when SQUARE_ENVIRONMENT is unset', () => {
      delete process.env.SQUARE_ENVIRONMENT;
      expect(build().svc.isConfigured()).toBe(true);
    });
  });

  // ─── buildAuthorizeUrl ─────────────────────────────────────────────────────

  describe('buildAuthorizeUrl', () => {
    it('points at the production authorize endpoint by default', () => {
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url.startsWith('https://connect.squareup.com/oauth2/authorize?')).toBe(true);
    });

    it('points at the sandbox host when SQUARE_ENVIRONMENT=sandbox', () => {
      setEnv({ SQUARE_ENVIRONMENT: 'sandbox' });
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url.startsWith('https://connect.squareupsandbox.com/oauth2/authorize?')).toBe(true);
    });

    // A typo must never silently point a sandbox connection at live payment data.
    it('falls back to production for an unrecognised SQUARE_ENVIRONMENT', () => {
      setEnv({ SQUARE_ENVIRONMENT: 'staging' });
      expect(build().svc.buildAuthorizeUrl(ORG, USER).startsWith('https://connect.squareup.com/')).toBe(true);
    });

    it('requests space-delimited scopes covering exactly what the shipped components need', () => {
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      const scopes = (url.searchParams.get('scope') ?? '').split(' ');
      expect(scopes).toEqual(expect.arrayContaining(['MERCHANT_PROFILE_READ', 'PAYMENTS_READ', 'PAYMENTS_WRITE', 'CUSTOMERS_READ', 'CUSTOMERS_WRITE', 'ORDERS_READ', 'ORDERS_WRITE']));
      // Guard against scope creep: anything beyond this set needs a deliberate change.
      expect(scopes).toHaveLength(7);
    });

    it('sets session=false so a second account is not silently re-authorized as the first', () => {
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('session')).toBe('false');
    });

    it('includes the required OAuth params', () => {
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('client_id')).toBe('square-app-id');
      expect(url.searchParams.get('redirect_uri')).toContain('square/oauth/callback');
      expect(url.searchParams.get('state')).toBeTruthy();
    });

    it('never puts the application secret in the authorize URL', () => {
      expect(build().svc.buildAuthorizeUrl(ORG, USER)).not.toContain('square-app-secret');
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
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('claims the nonce under a square-scoped Redis key', async () => {
      const { svc, redis } = build();
      stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));
      const [key, , , , mode] = redis.set.mock.calls[0] as [string, string, string, number, string];
      expect(key).toMatch(/^kf:oauth:square:state:/);
      expect(mode).toBe('NX');
    });
  });

  // ─── completeCallback — code exchange ──────────────────────────────────────

  describe('completeCallback — code exchange', () => {
    it('posts a JSON body to the environment-matched token endpoint', async () => {
      const { svc } = build();
      const fetchSpy = stubHappyPath();
      await svc.completeCallback('the-code', mintState({ organizationId: ORG, userId: USER }));

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://connect.squareup.com/oauth2/token');
      // Square's token endpoint takes JSON, not form-encoding — the one place it
      // differs from every other vendor in the fleet.
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
      const body = JSON.parse(init.body as string) as Record<string, string>;
      expect(body.grant_type).toBe('authorization_code');
      expect(body.code).toBe('the-code');
      expect(body.client_id).toBe('square-app-id');
      expect(body.client_secret).toBe('square-app-secret');
    });

    it('surfaces a re-authorize message (not the vendor text) on a 400', async () => {
      const { svc } = build();
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ errors: [{ category: 'INVALID_REQUEST_ERROR', detail: 'internal detail leak' }] }),
      });
      await expect(svc.completeCallback('bad-code', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(/must be re-authorized/i);
    });

    it('fails when the token response carries no merchant_id', async () => {
      const { svc } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) });
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'SQUARE_OAUTH_NO_MERCHANT' },
      });
    });
  });

  // ─── completeCallback — location discovery ────────────────────────────────

  describe('completeCallback — location discovery', () => {
    it('records the first location as the instance default', async () => {
      const { svc, instanceCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata.locationId).toBe('L-PRIMARY');
      expect(metadata.merchantName).toBe('Main Street');
    });

    // Location discovery runs AFTER a successful token exchange, so a failure
    // there must not discard a perfectly good authorization.
    it('still creates the connection when the locations call fails', async () => {
      const { svc, instanceCreate } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-1', refresh_token: 'rt-1', merchant_id: MERCHANT_ID }) }, { ok: false, status: 500, json: () => Promise.resolve({}) });

      const result = await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));
      expect(result).toEqual({ connectorInstanceId: 'new-instance-id' });
      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata.locationId).toBeNull();
    });

    it('still creates the connection when the seller has no locations yet', async () => {
      const { svc, instanceCreate } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-1', refresh_token: 'rt-1', merchant_id: MERCHANT_ID }) }, { ok: true, json: () => Promise.resolve({ locations: [] }) });

      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));
      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata.locationId).toBeNull();
    });
  });

  // ─── completeCallback — persistence ────────────────────────────────────────

  describe('completeCallback — persistence', () => {
    it('stores both tokens plus an expiry marker in the secret, and only non-secrets in metadata', async () => {
      const { svc, secretRefCreate, instanceCreate } = build();
      stubHappyPath();
      const result = await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      expect(result).toEqual({ connectorInstanceId: 'new-instance-id' });

      const secretValue = JSON.parse(secretRefCreate.mock.calls[0][1].value) as Record<string, unknown>;
      expect(secretValue.accessToken).toBe('at-1');
      expect(secretValue.refreshToken).toBe('rt-1');
      expect(typeof secretValue.accessTokenExpiresAt).toBe('number');

      const created = instanceCreate.mock.calls[0]?.[0] as { authType: string; metadata: Record<string, unknown> };
      expect(created.authType).toBe(ConnectorAuthTypeENUM.SQUARE_OAUTH2);
      expect(created.metadata).toEqual({
        merchantId: MERCHANT_ID,
        environment: 'production',
        locationId: 'L-PRIMARY',
        merchantName: 'Main Street',
        oauthAccountId: MERCHANT_ID,
      });
    });

    it('never puts a token or the application secret in instance metadata', async () => {
      const { svc, instanceCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      const serialised = JSON.stringify((instanceCreate.mock.calls[0]?.[0] as { metadata: unknown }).metadata);
      expect(serialised).not.toContain('at-1');
      expect(serialised).not.toContain('rt-1');
      expect(serialised).not.toContain('square-app-secret');
    });

    it('records the sandbox environment on the instance so the runner targets the right host', async () => {
      setEnv({ SQUARE_ENVIRONMENT: 'sandbox' });
      const { svc, instanceCreate } = build();
      const fetchSpy = stubHappyPath();
      await svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }));

      expect((fetchSpy.mock.calls[0] as [string])[0]).toBe('https://connect.squareupsandbox.com/oauth2/token');
      expect((fetchSpy.mock.calls[1] as [string])[0]).toBe('https://connect.squareupsandbox.com/v2/locations');
      const metadata = (instanceCreate.mock.calls[0]?.[0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata.environment).toBe('sandbox');
    });

    it('fails when the square connector row has not been seeded', async () => {
      const { svc, connectorRead } = build();
      (connectorRead.findOne as jest.Mock).mockResolvedValue(null);
      stubHappyPath();
      await expect(svc.completeCallback('code', mintState({ organizationId: ORG, userId: USER }))).rejects.toMatchObject({
        response: { code: 'SQUARE_CONNECTOR_NOT_SEEDED' },
      });
    });
  });
});

// ---------------------------------------------------------------------------
// parseSquareExpiresAt — Square reports a TIMESTAMP where everyone else sends a
// DURATION, so this conversion is the seam most likely to silently misbehave.
// ---------------------------------------------------------------------------

describe('parseSquareExpiresAt', () => {
  const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

  it('converts an RFC 3339 timestamp to the remaining seconds', () => {
    const oneHourOut = new Date(Date.now() + 3600 * 1000).toISOString();
    const seconds = parseSquareExpiresAt(oneHourOut);
    expect(seconds).toBeGreaterThan(3500);
    expect(seconds).toBeLessThanOrEqual(3600);
  });

  it('falls back to 30 days when the field is absent', () => {
    expect(parseSquareExpiresAt(undefined)).toBe(THIRTY_DAYS_SEC);
  });

  it('falls back to 30 days on an unparseable value', () => {
    expect(parseSquareExpiresAt('not-a-date')).toBe(THIRTY_DAYS_SEC);
  });

  // A past timestamp would otherwise persist an already-expired marker and force
  // a refresh on literally every resolve.
  it('falls back to 30 days on an already-past timestamp', () => {
    expect(parseSquareExpiresAt(new Date(Date.now() - 60_000).toISOString())).toBe(THIRTY_DAYS_SEC);
  });
});
