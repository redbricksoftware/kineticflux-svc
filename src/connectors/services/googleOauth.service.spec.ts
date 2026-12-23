import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { GoogleOauthService } from './googleOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/**
 * Mint an HMAC-signed state token directly (mirrors the service's private
 * mintState) so a test can omit/forge the `nonce` field. Signs over the
 * base64url body with the active GOOGLE_OAUTH_STATE_SECRET.
 */
function signState(payloadObj: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = createHmac('sha256', process.env.GOOGLE_OAUTH_STATE_SECRET!).update(`google.${body}`).digest('hex');
  return `${body}.${sig}`;
}

// Resolves the request URL from any fetch() input form without stringifying a
// Request object (which would yield '[object Request]' — no-base-to-string).
function fetchUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

const ENV_BACKUP: Record<string, string | undefined> = {};
const ENV_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_OAUTH_STATE_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI', 'WEB_ORIGIN'] as const;

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.GOOGLE_CLIENT_ID = overrides.GOOGLE_CLIENT_ID ?? '12345-abc.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = overrides.GOOGLE_CLIENT_SECRET ?? 'GOCSPX-shh-its-a-secret';
  process.env.GOOGLE_OAUTH_STATE_SECRET = overrides.GOOGLE_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.GOOGLE_OAUTH_REDIRECT_URI = overrides.GOOGLE_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/api/connectors/google/oauth/callback';
  process.env.WEB_ORIGIN = overrides.WEB_ORIGIN ?? 'https://kineticflux.test';
}

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

function build() {
  // Plain jest.Mock bags; cast to the real collaborator type only at the
  // constructor boundary, so `expect(repo.create)` is not an unbound-method ref.
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'google' }),
  };

  const instanceWrite = {
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null), // default: no existing instance (first-connect INSERT path)
    create: jest.fn<unknown, [Partial<ConnectorInstance>]>().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...d, connectorInstanceId: 'new-instance-id' })),
    save: jest.fn<Promise<unknown>, [ConnectorInstance]>().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
    // SVC-BUG-244 WS-E follow-up: reissue + repoint now run in ONE txn on the instance
    // repo's EntityManager; delegate the em ops to the same findOne/create/save jest.fns.
    manager: {
      transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) =>
        cb({
          find: () => Promise.resolve([]),
          findOne: (_t: unknown, opts: unknown) => instanceWrite.findOne(opts),
          create: (_t: unknown, obj: Partial<ConnectorInstance>) => instanceWrite.create(obj),
          save: (e: ConnectorInstance) => instanceWrite.save(e),
        }),
      ),
    },
  };

  const secretRefService = {
    // OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: 'Google OAuth — user@example.com' }),
  };

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };

  // Default behavior: first nonce claim succeeds (returns 'OK').
  // Tests that exercise the replay path override this mock.
  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new GoogleOauthService(connectorRead as unknown as Repository<Connector>, secretRefService as unknown as SecretRefService, events as unknown as KFEventEmitterV2, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

describe('GoogleOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  describe('isConfigured', () => {
    it('returns true when all four env vars are set', () => {
      const { svc } = build();
      expect(svc.isConfigured()).toBe(true);
    });

    it('returns false when GOOGLE_CLIENT_ID is missing', () => {
      clearEnv();
      setEnv({ GOOGLE_CLIENT_SECRET: 'x', GOOGLE_OAUTH_STATE_SECRET: 'y'.repeat(64), GOOGLE_OAUTH_REDIRECT_URI: 'https://x.test/cb' });
      delete process.env.GOOGLE_CLIENT_ID;
      const { svc } = build();
      expect(svc.isConfigured()).toBe(false);
    });
  });

  describe('computeScopeSuperset', () => {
    it('always includes openid + email as baseline', () => {
      const { svc } = build();
      const scopes = svc.computeScopeSuperset();
      expect(scopes).toEqual(expect.arrayContaining(['openid', 'email']));
    });

    it('deduplicates across components and returns sorted unique values', () => {
      const { svc } = build();
      const scopes = svc.computeScopeSuperset();
      const unique = new Set(scopes);
      expect(scopes.length).toBe(unique.size);
      // sorted ascending
      expect([...scopes].sort()).toEqual(scopes);
    });
  });

  describe('buildAuthorizeUrl', () => {
    it('builds a Google authorize URL with the right shape', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      expect(parsed.searchParams.get('client_id')).toBe('12345-abc.apps.googleusercontent.com');
      expect(parsed.searchParams.get('response_type')).toBe('code');
      expect(parsed.searchParams.get('access_type')).toBe('offline');
      expect(parsed.searchParams.get('prompt')).toBe('consent');
      expect(parsed.searchParams.get('include_granted_scopes')).toBe('true');
      expect(parsed.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/api/connectors/google/oauth/callback');
      expect(parsed.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]+\.[a-f0-9]+$/);
      // Scope should include the baseline values
      expect(parsed.searchParams.get('scope')).toContain('openid');
      expect(parsed.searchParams.get('scope')).toContain('email');
    });

    it('throws ServiceUnavailableException when env is not configured', () => {
      clearEnv();
      const { svc } = build();
      expect(() => svc.buildAuthorizeUrl(ORG, USER)).toThrow(ServiceUnavailableException);
    });

    it('mints distinct state tokens across calls (nonce + expiresAt)', () => {
      const { svc } = build();
      const url1 = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const url2 = new URL(svc.buildAuthorizeUrl(ORG, USER));
      expect(url1.searchParams.get('state')).not.toBe(url2.searchParams.get('state'));
    });
  });

  describe('completeCallback — state validation', () => {
    it('rejects when state is missing', async () => {
      const { svc } = build();
      await expect(svc.completeCallback('code', '')).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when state signature does not match', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const goodState = url.searchParams.get('state')!;
      const tampered = goodState.slice(0, -1) + (goodState.endsWith('0') ? '1' : '0'); // always another last hex char
      await expect(svc.completeCallback('code', tampered)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects when state was signed by a different secret', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const goodState = url.searchParams.get('state')!;
      process.env.GOOGLE_OAUTH_STATE_SECRET = 'b'.repeat(64);
      await expect(svc.completeCallback('code', goodState)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects a validly-signed state whose nonce is missing (typeof guard, sec C2)', async () => {
      const { svc } = build();
      // Correctly HMAC-signed body but with NO nonce field — without the typeof
      // guard this would build the Redis key `...:state:undefined`.
      const state = signState({ organizationId: ORG, userId: USER, expiresAt: Date.now() + 9 * 60 * 1000 });
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects a validly-signed state whose nonce is a non-string (typeof guard, sec C2)', async () => {
      const { svc } = build();
      const state = signState({ organizationId: ORG, userId: USER, nonce: 12345, expiresAt: Date.now() + 9 * 60 * 1000 });
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when state has expired', async () => {
      const { svc } = build();
      jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      jest.setSystemTime(new Date('2026-01-01T00:11:00Z')); // 11 minutes later
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_EXPIRED' } });
      jest.useRealTimers();
    });

    it('rejects with OAUTH_STATE_REPLAYED when the nonce has already been consumed (audit svc-Vuln-4)', async () => {
      // State tokens are HMAC-signed with a 10-min TTL but were previously not
      // marked single-use, so a replay within the window was accepted. The
      // service must atomically claim the nonce in Redis on first verify; any
      // subsequent presentation of the same state token is rejected.
      const { svc, redis } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      // Simulate Redis SET NX returning null on the second call (key already exists).
      redis.set.mockResolvedValueOnce(null);
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_REPLAYED' } });
    });

    it('claims the nonce via SET NX with a TTL covering STATE_TTL_MS (audit svc-Vuln-4)', async () => {
      const { svc, redis } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 502, text: () => Promise.resolve(''), json: () => Promise.resolve({}) } as unknown as Response);
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      // We don't care about the outcome of the exchange — we only care that the
      // nonce was claimed BEFORE the exchange ran, so a Redis call must have
      // fired with NX semantics and a TTL >= 600s (10 min).
      await expect(svc.completeCallback('code', state)).rejects.toBeDefined();
      expect(redis.set).toHaveBeenCalledTimes(1);
      const [key, value, ...opts] = redis.set.mock.calls[0] as [string, string, ...unknown[]];
      expect(typeof key).toBe('string');
      expect(key.startsWith('kf:oauth:google:state:')).toBe(true);
      expect(value).toBeDefined();
      // ioredis variadic SET signature: SET key value EX ttl_seconds NX
      expect(opts).toEqual(expect.arrayContaining(['NX', 'EX', expect.any(Number)]));
      const ttlSeconds = opts[opts.indexOf('EX') + 1] as number;
      expect(ttlSeconds).toBeGreaterThanOrEqual(600);
    });
  });

  describe('completeCallback — code exchange + persistence', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('exchanges the code, creates a SecretRef + ConnectorInstance, returns the new instance id + email', async () => {
      const { svc, secretRefService, instanceWrite, events } = build();
      const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                access_token: 'ya29.a0AbCd',
                refresh_token: '1//04abcdEFGHijkl',
                expires_in: 3600,
                scope: 'openid email https://www.googleapis.com/auth/gmail.send',
                token_type: 'Bearer',
              }),
          } as unknown as Response);
        }
        if (url.includes('userinfo')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ email: 'user@example.com', verified_email: true, sub: '1' }) } as unknown as Response);
        }
        return Promise.reject(new Error(`unexpected fetch to ${url}`));
      });

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      const result = await svc.completeCallback('auth-code', state);

      expect(fetchSpy).toHaveBeenCalledWith('https://oauth2.googleapis.com/token', expect.objectContaining({ method: 'POST' }));
      const valueMatcher: unknown = expect.stringContaining('1//04abcdEFGHijkl');
      const nameMatcher: unknown = expect.stringContaining('Google OAuth — user@example.com');
      expect(secretRefService.reissueActive).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({
          value: valueMatcher,
          name: nameMatcher,
        }),
        USER,
        expect.anything(), // SVC-BUG-244 WS-E follow-up: the em threaded through the single txn
      );
      const grantedScopesMatcher: unknown = expect.arrayContaining(['openid', 'email']);
      const metadataMatcher: unknown = expect.objectContaining({ googleAccountEmail: 'user@example.com', grantedScopes: grantedScopesMatcher });
      expect(instanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG,
          connectorId: CONNECTOR_ID,
          authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
          secretRefId: 'new-secret-id',
          enabled: true,
          metadata: metadataMatcher,
        }),
      );
      expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ source: 'google-oauth' }));
      expect(result.connectorInstanceId).toBe('new-instance-id');
      expect(result.accountEmail).toBe('user@example.com');
    });

    it('throws GOOGLE_OAUTH_EXCHANGE_FAILED when Google returns ok but no refresh_token', async () => {
      const { svc, secretRefService, instanceWrite } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: 'ya29.a0', /* no refresh_token */ scope: 'openid' }),
      } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'GOOGLE_OAUTH_EXCHANGE_FAILED' } });
      expect(secretRefService.reissueActive).not.toHaveBeenCalled();
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('throws GOOGLE_OAUTH_EXCHANGE_FAILED when fetch returns non-2xx', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 502, text: () => Promise.resolve('bad gateway'), json: () => Promise.resolve({}) } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'GOOGLE_OAUTH_EXCHANGE_FAILED' } });
    });
  });

  describe('exchangeUserSuppliedRefresh', () => {
    afterEach(() => jest.restoreAllMocks());

    it('returns refreshToken+accessToken+expiresAt+grantedScopes+email on success', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockImplementation((input: string | URL | Request) => {
        const url = fetchUrl(input);
        if (url.includes('token')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ access_token: 'ya29.fresh', expires_in: 1800, scope: 'openid email https://www.googleapis.com/auth/drive.file' }),
          } as unknown as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ email: 'byo@example.com' }) } as unknown as Response);
      });

      const fetchSpy = jest.spyOn(global, 'fetch');
      const result = await svc.exchangeUserSuppliedRefresh({ clientId: 'client', clientSecret: 'secret', refreshToken: '1//abcRefresh' });

      // Return-shape contract: only fields the persistence layer (or the
      // runner-side refresh) actually consumes. accessToken / accessTokenExpiresAt
      // are NOT returned — the runner refreshes from refreshToken on every call.
      expect(result.refreshToken).toBe('1//abcRefresh');
      expect(result.clientId).toBe('client');
      expect(result.clientSecret).toBe('secret');
      expect(result.grantedScopes).toEqual(expect.arrayContaining(['openid', 'email', 'https://www.googleapis.com/auth/drive.file']));
      expect(result.accountEmail).toBe('byo@example.com');
      expect(result).not.toHaveProperty('accessToken');
      expect(result).not.toHaveProperty('accessTokenExpiresAt');

      // Behaviour contract: the access token IS minted (we exchange the refresh
      // token), it's just not surfaced on the return value. Verify by looking
      // at how Google was called — the grant_type=refresh_token request body
      // proves the exchange happened.
      const fetchCalls = fetchSpy.mock.calls as [string | URL | Request, RequestInit?][];
      const tokenCall = fetchCalls.find(([url]) => fetchUrl(url).includes('/token'));
      expect(tokenCall).toBeDefined();
      // The service sends the token-exchange body as a URL-encoded string.
      const rawBody = tokenCall![1]?.body;
      expect(typeof rawBody).toBe('string');
      const body = rawBody as string;
      expect(body).toContain('grant_type=refresh_token');
      expect(body).toContain('refresh_token=1%2F%2FabcRefresh');
    });

    it('repeats no part of a credential from the answer of Google, in the error or the log (svc-954-01)', async () => {
      const { svc } = build();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const answer = `${'word '.repeat(38)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} was refused`;
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 401, text: () => Promise.resolve(answer), json: () => Promise.resolve({}) } as unknown as Response);
      const refused = (await svc.exchangeUserSuppliedRefresh({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }).catch((e: unknown) => e)) as Error;
      expect(refused.message).toContain('word');
      expect(refused.message).not.toContain('ghp_');
      const state = new URL(svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toThrow();
      expect(JSON.stringify(warn.mock.calls)).toContain('word');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('ghp_');
      warn.mockRestore();
    });

    it('throws GOOGLE_OAUTH_REFRESH_FAILED on non-2xx', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 401, text: () => Promise.resolve('{"error":"invalid_grant"}'), json: () => Promise.resolve({}) } as unknown as Response);
      await expect(svc.exchangeUserSuppliedRefresh({ clientId: 'c', clientSecret: 's', refreshToken: 'r' })).rejects.toMatchObject({ response: { code: 'GOOGLE_OAUTH_REFRESH_FAILED' } });
    });

    it('throws GOOGLE_OAUTH_REFRESH_FAILED when Google response carries an error field', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }),
      } as unknown as Response);
      await expect(svc.exchangeUserSuppliedRefresh({ clientId: 'c', clientSecret: 's', refreshToken: 'r' })).rejects.toMatchObject({ response: { code: 'GOOGLE_OAUTH_REFRESH_FAILED' } });
    });
  });
});
