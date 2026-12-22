import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { MondayOauthService } from './mondayOauth.service.js';
import { MondayTokenService } from './mondayToken.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

/**
 * MondayOauthService — the authorization-code handshake.
 *
 * Beyond the wire shape, the assertions that matter are the ones the shared
 * base's security properties rest on (vendor-bound state HMAC, single-use Redis
 * nonce, expiry) plus the two monday-specific ones: the OAuth token must be
 * presented as a BEARER token on the discovery call (the personal-API-token arm
 * sends it raw, and getting this backwards silently 401s every connection), and
 * the persisted Vault blob must contain the access token ALONE — monday issues
 * no refresh token, and the client secret must never enter the envelope.
 */

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ACCOUNT_ID = '12345678';

const ENV_KEYS = ['MONDAY_OAUTH_CLIENT_ID', 'MONDAY_OAUTH_CLIENT_SECRET', 'MONDAY_OAUTH_STATE_SECRET', 'MONDAY_OAUTH_REDIRECT_URI'] as const;
// The base falls back to this shared key, so a leftover value in the ambient
// env would mask a "state secret missing" case. Cleared alongside the rest.
const ALL_ENV_KEYS = [...ENV_KEYS, 'OAUTH_STATE_SECRET'] as const;

const ENV_BACKUP: Record<string, string | undefined> = {};
const CLIENT_SECRET = 'monday-client-secret';
const REDIRECT_URI = 'https://kineticflux.test/connectors/monday/oauth/callback';

function setEnv(overrides: Partial<Record<(typeof ALL_ENV_KEYS)[number], string>> = {}) {
  for (const k of ALL_ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.MONDAY_OAUTH_CLIENT_ID = overrides.MONDAY_OAUTH_CLIENT_ID ?? 'monday-client-id';
  process.env.MONDAY_OAUTH_CLIENT_SECRET = overrides.MONDAY_OAUTH_CLIENT_SECRET ?? CLIENT_SECRET;
  process.env.MONDAY_OAUTH_STATE_SECRET = overrides.MONDAY_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.MONDAY_OAUTH_REDIRECT_URI = overrides.MONDAY_OAUTH_REDIRECT_URI ?? REDIRECT_URI;
  delete process.env.OAUTH_STATE_SECRET;
}

function restoreEnv() {
  for (const k of ALL_ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

type FetchStubResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): jest.Mock {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  for (const r of responses) fn.mockResolvedValueOnce({ status: 200, ...r } as unknown as Response);
  global.fetch = fn;
  return fn;
}
const ORIGINAL_FETCH = global.fetch;

function build() {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'monday' }),
  } as unknown as Repository<Connector>;

  const instanceCreate = jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...d, connectorInstanceId: 'new-instance-id' }));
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

  const secretRefCreate = fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: 'Monday.com OAuth' });
  const secretRefService = { reissueActive: secretRefCreate } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = { set: jest.fn().mockResolvedValue('OK') };

  // The REAL token service — its fetch call is what `stubFetch` feeds, so the
  // exchange wire shape is exercised rather than mocked away.
  const mondayToken = new MondayTokenService();

  const svc = new MondayOauthService(connectorRead, secretRefService, events, mondayToken, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, instanceCreate, secretRefCreate, events, redis };
}

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number; prefix?: string }): string {
  const stateSecret = process.env.MONDAY_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret)
    .update(`${payload.prefix ?? 'monday'}.${body}`)
    .digest('hex');
  return `${body}.${sig}`;
}

/** The two responses a happy-path callback consumes: token exchange, then the `me` query. */
function stubHappyPath(): jest.Mock {
  return stubFetch(
    { ok: true, json: () => Promise.resolve({ access_token: 'at-1', token_type: 'Bearer', scope: 'boards:read webhooks:write' }) },
    { ok: true, json: () => Promise.resolve({ data: { me: { id: 87654321, name: 'Ada', account: { id: ACCOUNT_ID, name: 'Acme Workspace' } } } }) },
  );
}

describe('MondayOauthService', () => {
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

    it('treats a set-but-empty value as unset (repo-wide env convention)', () => {
      process.env.MONDAY_OAUTH_CLIENT_ID = '';
      expect(build().svc.isConfigured()).toBe(false);
    });
  });

  // ─── buildAuthorizeUrl ─────────────────────────────────────────────────────

  describe('buildAuthorizeUrl', () => {
    it('points at monday auth host with client_id, redirect_uri, scope and state', () => {
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      expect(url.origin + url.pathname).toBe('https://auth.monday.com/oauth2/authorize');
      expect(url.searchParams.get('client_id')).toBe('monday-client-id');
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
      expect(url.searchParams.get('state')).toBeTruthy();
    });

    it('requests webhooks:write — the scope that makes deliveries arrive JWT-signed', () => {
      // This is the whole point of the OAuth arm. Losing this scope silently
      // reverts monday_webhook_trigger to unsigned (rejected) deliveries.
      const url = new URL(build().svc.buildAuthorizeUrl(ORG, USER));
      const scopes = (url.searchParams.get('scope') ?? '').split(' ');
      expect(scopes).toContain('webhooks:write');
      expect(scopes).toContain('boards:read');
    });

    it('NEVER puts the client secret in the authorize URL', () => {
      const url = build().svc.buildAuthorizeUrl(ORG, USER);
      expect(url).not.toContain(CLIENT_SECRET);
    });

    it('mints a DIFFERENT state on every call (fresh nonce)', () => {
      const { svc } = build();
      const a = new URL(svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state');
      const b = new URL(svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state');
      expect(a).not.toBe(b);
    });

    it('throws 503 when the deployment has no monday OAuth app configured', () => {
      delete process.env.MONDAY_OAUTH_CLIENT_ID;
      expect(() => build().svc.buildAuthorizeUrl(ORG, USER)).toThrow(ServiceUnavailableException);
    });
  });

  // ─── completeCallback: state security ──────────────────────────────────────

  describe('completeCallback — state verification', () => {
    it('rejects a state signed with the wrong secret', async () => {
      const state = mintState({ organizationId: ORG, userId: USER });
      process.env.MONDAY_OAUTH_STATE_SECRET = 'b'.repeat(64);
      stubHappyPath();
      await expect(build().svc.completeCallback('code-1', state)).rejects.toThrow(BadRequestException);
    });

    it('rejects a state minted for a DIFFERENT vendor under the same shared secret', async () => {
      // The base binds `statePrefix` INSIDE the HMAC precisely so a token minted
      // at another vendor's /start cannot be presented at monday's callback.
      const foreign = mintState({ organizationId: ORG, userId: USER, prefix: 'gusto' });
      stubHappyPath();
      await expect(build().svc.completeCallback('code-1', foreign)).rejects.toThrow(BadRequestException);
    });

    it('rejects an expired state', async () => {
      const state = mintState({ organizationId: ORG, userId: USER, expiresAt: Date.now() - 1000 });
      stubHappyPath();
      await expect(build().svc.completeCallback('code-1', state)).rejects.toThrow(BadRequestException);
    });

    it('rejects a replayed state — the Redis nonce claim is single-use', async () => {
      const { svc, redis } = build();
      redis.set.mockResolvedValueOnce(null); // SET NX lost the race
      stubHappyPath();
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(BadRequestException);
    });

    it('claims the nonce under a monday-scoped Redis key', async () => {
      const { svc, redis } = build();
      stubHappyPath();
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER, nonce: 'nonce-abc' }));
      expect(redis.set).toHaveBeenCalledWith('kf:oauth:monday:state:nonce-abc', '1', 'EX', expect.any(Number), 'NX');
    });

    it('does NOT exchange the code when state verification fails', async () => {
      // A forged state must never reach the token endpoint.
      const fetchMock = stubHappyPath();
      await expect(build().svc.completeCallback('code-1', 'not-a-valid-state')).rejects.toThrow(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── completeCallback: happy path ──────────────────────────────────────────

  describe('completeCallback — success', () => {
    it('exchanges the code then reads the account, and persists the instance', async () => {
      const { svc, secretRefCreate, instanceCreate } = build();
      const fetchMock = stubHappyPath();

      const result = await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));
      expect(result).toEqual({ connectorInstanceId: 'new-instance-id' });

      expect(fetchMock.mock.calls[0][0]).toBe('https://auth.monday.com/oauth2/token');
      expect(fetchMock.mock.calls[1][0]).toBe('https://api.monday.com/v2');

      const instance = instanceCreate.mock.calls[0][0] as Partial<ConnectorInstance>;
      expect(instance.authType).toBe(ConnectorAuthTypeENUM.MONDAY_OAUTH2);
      expect(instance.metadata).toMatchObject({ accountId: ACCOUNT_ID, accountName: 'Acme Workspace', userId: '87654321' });
      expect(secretRefCreate).toHaveBeenCalled();
    });

    it('sends the OAuth token as a BEARER token on the discovery call', async () => {
      // monday's personal API tokens are sent RAW; OAuth tokens are bearer
      // (`token_type: "Bearer"`). Getting this backwards 401s every connection,
      // and the failure would look like a bad credential rather than a bug.
      const { svc } = build();
      const fetchMock = stubHappyPath();
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));

      const meInit = fetchMock.mock.calls[1][1] as RequestInit;
      expect((meInit.headers as Record<string, string>)['Authorization']).toBe('Bearer at-1');
    });

    it('persists ONLY the accessToken to Vault — no refresh token, no client secret', async () => {
      const { svc, secretRefCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));

      const vault = JSON.parse((secretRefCreate.mock.calls[0][1] as { value: string }).value) as Record<string, unknown>;
      // Whole-set equality: monday issues no refresh token and its tokens never
      // expire, so anything beyond this is a regression.
      expect(Object.keys(vault)).toEqual(['accessToken']);
      expect(vault.accessToken).toBe('at-1');
      expect(JSON.stringify(vault)).not.toContain(CLIENT_SECRET);
    });

    it('keeps the client secret out of instance metadata', async () => {
      const { svc, instanceCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));

      const instance = instanceCreate.mock.calls[0][0] as Partial<ConnectorInstance>;
      expect(JSON.stringify(instance.metadata)).not.toContain(CLIENT_SECRET);
    });

    it('records the granted scope so a missing webhooks:write is diagnosable later', async () => {
      const { svc, instanceCreate } = build();
      stubHappyPath();
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));

      const instance = instanceCreate.mock.calls[0][0] as Partial<ConnectorInstance>;
      expect((instance.metadata as Record<string, unknown>).grantedScope).toBe('boards:read webhooks:write');
    });

    it('tolerates an account with no name', async () => {
      const { svc, instanceCreate } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-1' }) }, { ok: true, json: () => Promise.resolve({ data: { me: { id: 1, account: { id: ACCOUNT_ID } } } }) });
      await svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }));
      const instance = instanceCreate.mock.calls[0][0] as Partial<ConnectorInstance>;
      expect((instance.metadata as Record<string, unknown>).accountName).toBeNull();
    });
  });

  // ─── completeCallback: failure paths ───────────────────────────────────────

  describe('completeCallback — failures', () => {
    it('throws when the monday connector row is not seeded', async () => {
      const { svc, connectorRead } = build();
      (connectorRead.findOne as jest.Mock).mockResolvedValue(null);
      stubHappyPath();
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(BadRequestException);
    });

    it('throws when the me query returns GraphQL errors (HTTP 200)', async () => {
      // monday reports GraphQL failures with a 200 status — a naive `resp.ok`
      // check alone would persist an instance with no account id.
      const { svc, secretRefCreate } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-1' }) }, { ok: true, json: () => Promise.resolve({ errors: [{ message: 'Not authorized' }] }) });
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(BadRequestException);
      expect(secretRefCreate).not.toHaveBeenCalled();
    });

    it('throws when the me query reports no account id', async () => {
      const { svc } = build();
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at-1' }) }, { ok: true, json: () => Promise.resolve({ data: { me: { id: 1 } } }) });
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(/did not report an account/);
    });

    it('throws 503 before touching the network when OAuth is not configured', async () => {
      delete process.env.MONDAY_OAUTH_CLIENT_SECRET;
      const fetchMock = stubHappyPath();
      await expect(build().svc.completeCallback('code-1', 'whatever')).rejects.toThrow(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not persist anything when the token exchange fails', async () => {
      const { svc, secretRefCreate } = build();
      stubFetch({ ok: false, status: 401, json: () => Promise.resolve({ error: 'invalid_grant' }) });
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).rejects.toThrow(BadRequestException);
      expect(secretRefCreate).not.toHaveBeenCalled();
    });
  });

  // ─── negative controls ─────────────────────────────────────────────────────

  describe('negative control — the state assertions are not vacuous', () => {
    it('a correctly-minted state DOES verify (so the rejections above mean something)', async () => {
      // Without this, every "rejects" test above would still pass if
      // completeCallback rejected unconditionally.
      const { svc } = build();
      stubHappyPath();
      await expect(svc.completeCallback('code-1', mintState({ organizationId: ORG, userId: USER }))).resolves.toEqual({ connectorInstanceId: 'new-instance-id' });
    });
  });
});
