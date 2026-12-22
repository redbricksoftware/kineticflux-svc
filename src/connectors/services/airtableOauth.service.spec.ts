import { BadRequestException } from '@nestjs/common';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { AirtableOauthService } from './airtableOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const ENV_KEYS = ['AIRTABLE_OAUTH_CLIENT_ID', 'AIRTABLE_OAUTH_CLIENT_SECRET', 'AIRTABLE_OAUTH_STATE_SECRET', 'AIRTABLE_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.AIRTABLE_OAUTH_CLIENT_ID = overrides.AIRTABLE_OAUTH_CLIENT_ID ?? 'airtable-client-id';
  process.env.AIRTABLE_OAUTH_CLIENT_SECRET = overrides.AIRTABLE_OAUTH_CLIENT_SECRET ?? 'airtable-client-secret';
  process.env.AIRTABLE_OAUTH_STATE_SECRET = overrides.AIRTABLE_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.AIRTABLE_OAUTH_REDIRECT_URI = overrides.AIRTABLE_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/airtable/oauth/callback';
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): void {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  for (const r of responses) fn.mockResolvedValueOnce(r as unknown as Response);
  global.fetch = fn;
}
const ORIGINAL_FETCH = global.fetch;

function build() {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'airtable' }),
  } as unknown as Repository<Connector>;

  const instanceWrite = {
    findOne: jest.fn().mockResolvedValue(null), // default: no existing instance (first-connect INSERT path)
    create: jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...d, connectorInstanceId: 'new-instance-id' })),
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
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

  // OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
  const secretRefService = { reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id' }) } as unknown as SecretRefService;
  const events = { emit: jest.fn().mockReturnValue(true) } as unknown as KFEventEmitterV2;

  // Redis stub backed by an in-memory map so the PKCE verifier round-trips and
  // the state single-use NX claim behaves like the real client. CRUCIALLY the
  // mutation is DEFERRED to a later microtask (the store is only written after
  // an awaited tick) — so a fire-and-forget `void redis.set(...)` / `void
  // redis.del(...)` leaves the store unchanged when the synchronous caller
  // returns, and only an `await`ed call observes the effect. This is what makes
  // the "awaited" assertions meaningful.
  const store = new Map<string, string>();
  const redis = {
    set: jest.fn(async (key: string, value: string, _ex?: string, _ttl?: number, nx?: string) => {
      await Promise.resolve();
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    del: jest.fn(async (key: string) => {
      await Promise.resolve();
      const existed = store.delete(key);
      return existed ? 1 : 0;
    }),
  };

  const svc = new AirtableOauthService(connectorRead, secretRefService, events, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis, store };
}

/** Mint a valid HMAC-signed state token (mirrors the service's mintState). */
function mintState(payload: { organizationId: string; userId: string; nonce: string; expiresAt?: number }): string {
  const stateSecret = process.env.AIRTABLE_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce,
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`airtable.${body}`).digest('hex');
  return `${body}.${sig}`;
}

describe('AirtableOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    restoreEnv();
    global.fetch = ORIGINAL_FETCH;
  });

  describe('buildAuthorizeUrl PKCE', () => {
    it('persists the code_verifier in Redis and returns the S256 authorize URL', async () => {
      const { svc, redis, store } = build();

      const url = await svc.buildAuthorizeUrl(ORG, USER);

      const pkceKeys = [...store.keys()].filter((k) => k.startsWith('kf:oauth:airtable:pkce:'));
      expect(pkceKeys).toHaveLength(1);
      expect(redis.set).toHaveBeenCalledWith(expect.stringMatching(/^kf:oauth:airtable:pkce:/), expect.any(String), 'EX', expect.any(Number));
      expect(url).toContain('code_challenge_method=S256');
      expect(url).toContain('code_challenge=');
    });

    it('AWAITS the verifier SET — a SET failure propagates instead of being swallowed', async () => {
      const { svc, redis } = build();
      // A fire-and-forget `void redis.set(...)` would NOT surface this rejection;
      // an awaited SET propagates it, proving the write is awaited.
      redis.set.mockRejectedValueOnce(new Error('redis SET down'));

      await expect(svc.buildAuthorizeUrl(ORG, USER)).rejects.toThrow('redis SET down');
    });
  });

  describe('completeCallback PKCE binding', () => {
    it('rejects a callback whose state nonce has no bound verifier (forged/mismatched state)', async () => {
      const { svc, redis } = build();

      // A validly-signed state but with a nonce that was NEVER paired with a
      // stored verifier — i.e. an attacker who forged a state (or replayed one
      // whose verifier belongs to a different nonce) cannot pair it.
      const orphanState = mintState({ organizationId: ORG, userId: USER, nonce: 'nonce-with-no-verifier' });

      await expect(svc.completeCallback('auth-code', orphanState)).rejects.toThrow(BadRequestException);
      await expect(svc.completeCallback('auth-code', mintState({ organizationId: ORG, userId: USER, nonce: 'nonce-with-no-verifier-2' }))).rejects.toMatchObject({
        response: { code: 'AIRTABLE_OAUTH_PKCE_EXPIRED' },
      });
      // No token exchange attempted when the verifier binding is absent.
      expect(redis.get).toHaveBeenCalled();
    });

    it('svc-032-01: authenticates the token request with HTTP Basic, as Airtable requires for a client with a secret', async () => {
      const { svc } = build();
      const state = new URL(await svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state')!;
      stubFetch({ ok: true, status: 200, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) }, { ok: true, status: 200, json: () => Promise.resolve({ id: 'usr1' }) });

      await svc.completeCallback('auth-code', state);

      const [url, init] = (global.fetch as unknown as jest.Mock).mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
      expect(url).toBe('https://airtable.com/oauth2/v1/token');
      const basic = Buffer.from(`${process.env.AIRTABLE_OAUTH_CLIENT_ID}:${process.env.AIRTABLE_OAUTH_CLIENT_SECRET}`).toString('base64');
      expect(init.headers.Authorization).toBe(`Basic ${basic}`);
      const body = new URLSearchParams(init.body);
      expect([...body.keys()].sort()).toEqual(['code', 'code_verifier', 'grant_type', 'redirect_uri']);
    });

    it('deletes the verifier (single-use) after a successful exchange', async () => {
      const { svc, redis, store } = build();

      // 1) Seed a real verifier via buildAuthorizeUrl so the nonce↔verifier
      //    binding is authentic.
      await svc.buildAuthorizeUrl(ORG, USER);
      const pkceKey = [...store.keys()].find((k) => k.startsWith('kf:oauth:airtable:pkce:'))!;
      const nonce = pkceKey.slice('kf:oauth:airtable:pkce:'.length);
      const state = mintState({ organizationId: ORG, userId: USER, nonce });

      // 2) Token exchange succeeds.
      stubFetch({ ok: true, status: 200, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'data.records:read' }) }, { ok: true, status: 200, json: () => Promise.resolve({ id: 'usr1' }) });

      const result = await svc.completeCallback('auth-code', state);
      expect(result.connectorInstanceId).toBe('new-instance-id');

      // The verifier must be deleted (single-use).
      expect(redis.del).toHaveBeenCalledWith(pkceKey);
      expect(store.has(pkceKey)).toBe(false);
    });

    it('AWAITS the verifier del — a del failure propagates instead of being swallowed', async () => {
      const { svc, redis, store } = build();

      await svc.buildAuthorizeUrl(ORG, USER);
      const pkceKey = [...store.keys()].find((k) => k.startsWith('kf:oauth:airtable:pkce:'))!;
      const nonce = pkceKey.slice('kf:oauth:airtable:pkce:'.length);
      const state = mintState({ organizationId: ORG, userId: USER, nonce });

      stubFetch({ ok: true, status: 200, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'data.records:read' }) });
      redis.del.mockRejectedValueOnce(new Error('redis DEL down'));

      // A `void redis.del(...)` would swallow this; an awaited del propagates it.
      await expect(svc.completeCallback('auth-code', state)).rejects.toThrow('redis DEL down');
    });
  });
});
