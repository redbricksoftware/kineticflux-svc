import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance, ConnectorAuthTypeENUM, SecretMadeForENUM } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { ZendeskOauthService } from './zendeskOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const SUBDOMAIN = 'acme';

const ENV_BACKUP: Record<string, string | undefined> = {};
const ENV_KEYS = ['ZENDESK_OAUTH_CLIENT_ID', 'ZENDESK_OAUTH_CLIENT_SECRET', 'ZENDESK_OAUTH_STATE_SECRET', 'ZENDESK_OAUTH_REDIRECT_URI'] as const;

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.ZENDESK_OAUTH_CLIENT_ID = overrides.ZENDESK_OAUTH_CLIENT_ID ?? 'zendesk-client-id';
  process.env.ZENDESK_OAUTH_CLIENT_SECRET = overrides.ZENDESK_OAUTH_CLIENT_SECRET ?? 'zendesk-client-secret';
  process.env.ZENDESK_OAUTH_STATE_SECRET = overrides.ZENDESK_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.ZENDESK_OAUTH_REDIRECT_URI = overrides.ZENDESK_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/zendesk/oauth/callback';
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'zendesk' }),
  };

  const instanceWrite = {
    find: jest.fn<Promise<unknown[]>, []>().mockResolvedValue([]),
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null), // default: no existing instance (create path)
    create: jest.fn<unknown, [Partial<ConnectorInstance>]>().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...d, connectorInstanceId: 'new-instance-id' })),
    save: jest.fn<Promise<unknown>, [ConnectorInstance]>().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
    // SVC-BUG-244 WS-E follow-up: the reissue + instance repoint now run in ONE txn on
    // the instance repo's EntityManager. The em delegates to the same findOne/create/save
    // jest.fns (dropping the EntityTarget first arg) so the existing assertions still hold.
    manager: {
      transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) =>
        cb({
          find: () => instanceWrite.find(),
          findOne: (_t: unknown, opts: unknown) => instanceWrite.findOne(opts),
          create: (_t: unknown, obj: Partial<ConnectorInstance>) => instanceWrite.create(obj),
          save: (entity: ConnectorInstance) => instanceWrite.save(entity),
        }),
      ),
    },
  };

  const secretRefService = {
    // OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: `Zendesk OAuth — ${SUBDOMAIN}` }),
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

  const svc = new ZendeskOauthService(connectorRead as unknown as Repository<Connector>, secretRefService as unknown as SecretRefService, events as unknown as KFEventEmitterV2, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

describe('ZendeskOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  // ─── isConfigured ─────────────────────────────────────────────────────────

  describe('isConfigured', () => {
    it('returns true when all four env vars are set', () => {
      const { svc } = build();
      expect(svc.isConfigured()).toBe(true);
    });

    it.each(ENV_KEYS)('returns false when %s is missing', (key) => {
      delete process.env[key];
      const { svc } = build();
      expect(svc.isConfigured()).toBe(false);
    });
  });

  // ─── buildAuthorizeUrl ────────────────────────────────────────────────────

  describe('buildAuthorizeUrl', () => {
    it('throws ServiceUnavailableException when env is not configured', () => {
      clearEnv();
      const { svc } = build();
      expect(() => svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN)).toThrow(ServiceUnavailableException);
    });

    it.each([
      ['empty string', ''],
      ['has dot (full domain)', 'acme.zendesk.com'],
      ['uppercase', 'Acme'],
      ['trailing hyphen', 'acme-'],
      ['leading hyphen', '-acme'],
      ['with scheme', 'https://acme'],
      ['64-char string (exceeds max)', 'a'.repeat(64)],
    ])('throws BadRequestException with ZENDESK_OAUTH_SUBDOMAIN_INVALID for bad subdomain: %s', (_label, bad) => {
      const { svc } = build();
      expect(() => svc.buildAuthorizeUrl(ORG, USER, bad)).toThrow(BadRequestException);
      const responseMatcher: unknown = expect.objectContaining({ code: 'ZENDESK_OAUTH_SUBDOMAIN_INVALID' });
      const subdomainErrMatcher: unknown = expect.objectContaining({ response: responseMatcher });
      expect(() => svc.buildAuthorizeUrl(ORG, USER, bad)).toThrow(subdomainErrMatcher as Error);
    });

    it('builds a per-tenant zendesk.com/oauth/authorizations/new URL with correct params', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN);
      const parsed = new URL(url);
      expect(parsed.host).toBe(`${SUBDOMAIN}.zendesk.com`);
      expect(parsed.pathname).toBe('/oauth/authorizations/new');
      expect(parsed.searchParams.get('client_id')).toBe('zendesk-client-id');
      expect(parsed.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/connectors/zendesk/oauth/callback');
      expect(parsed.searchParams.get('response_type')).toBe('code');
      expect(parsed.searchParams.get('scope')).toBe('read write');
      expect(parsed.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]+\.[a-f0-9]+$/);
    });

    it('mints distinct state tokens across calls (nonce + expiresAt)', () => {
      const { svc } = build();
      const url1 = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const url2 = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      expect(url1.searchParams.get('state')).not.toBe(url2.searchParams.get('state'));
    });
  });

  // ─── verifyState (via completeCallback) ──────────────────────────────────

  describe('verifyState matrix', () => {
    it('rejects when state is missing (empty string)', async () => {
      const { svc } = build();
      await expect(svc.completeCallback('code', '')).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when state has no dot (malformed)', async () => {
      const { svc } = build();
      await expect(svc.completeCallback('code', 'nodothere')).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when state signature does not match (bad HMAC)', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const goodState = url.searchParams.get('state')!;
      const tampered = goodState.slice(0, -1) + (goodState.endsWith('0') ? '1' : '0'); // deterministic flip
      await expect(svc.completeCallback('code', tampered)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects when state was signed by a different secret', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const goodState = url.searchParams.get('state')!;
      process.env.ZENDESK_OAUTH_STATE_SECRET = 'b'.repeat(64);
      await expect(svc.completeCallback('code', goodState)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when state has expired', async () => {
      const { svc } = build();
      jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      jest.setSystemTime(new Date('2026-01-01T00:11:00Z')); // 11 minutes later
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_EXPIRED' } });
      jest.useRealTimers();
    });

    it('rejects when payload is missing organizationId', async () => {
      const { svc } = build();
      // Forge a payload without organizationId
      const badPayload = { userId: USER, subdomain: SUBDOMAIN, nonce: 'abc', expiresAt: Date.now() + 60000 };
      const body = Buffer.from(JSON.stringify(badPayload)).toString('base64url');
      const sig = createHmac('sha256', process.env.ZENDESK_OAUTH_STATE_SECRET!).update(`zendesk.${body}`).digest('hex');
      await expect(svc.completeCallback('code', `${body}.${sig}`)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when payload is missing userId', async () => {
      const { svc } = build();
      const badPayload = { organizationId: ORG, subdomain: SUBDOMAIN, nonce: 'abc', expiresAt: Date.now() + 60000 };
      const body = Buffer.from(JSON.stringify(badPayload)).toString('base64url');
      const sig = createHmac('sha256', process.env.ZENDESK_OAUTH_STATE_SECRET!).update(`zendesk.${body}`).digest('hex');
      await expect(svc.completeCallback('code', `${body}.${sig}`)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when payload is missing subdomain', async () => {
      const { svc } = build();
      const badPayload = { organizationId: ORG, userId: USER, nonce: 'abc', expiresAt: Date.now() + 60000 };
      const body = Buffer.from(JSON.stringify(badPayload)).toString('base64url');
      const sig = createHmac('sha256', process.env.ZENDESK_OAUTH_STATE_SECRET!).update(`zendesk.${body}`).digest('hex');
      await expect(svc.completeCallback('code', `${body}.${sig}`)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects when payload is missing nonce (prevents undefined Redis key)', async () => {
      const { svc } = build();
      const badPayload = { organizationId: ORG, userId: USER, subdomain: SUBDOMAIN, expiresAt: Date.now() + 60000 };
      const body = Buffer.from(JSON.stringify(badPayload)).toString('base64url');
      const sig = createHmac('sha256', process.env.ZENDESK_OAUTH_STATE_SECRET!).update(`zendesk.${body}`).digest('hex');
      await expect(svc.completeCallback('code', `${body}.${sig}`)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects with OAUTH_STATE_REPLAYED when the nonce has already been consumed (audit svc-Vuln-4)', async () => {
      const { svc, redis } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      redis.set.mockResolvedValueOnce(null);
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_REPLAYED' } });
    });

    it('claims nonce via SET NX with a TTL covering STATE_TTL_MS (audit svc-Vuln-4)', async () => {
      const { svc, redis } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 502, text: () => Promise.resolve(''), json: () => Promise.resolve({}) } as Response);
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toBeDefined();
      expect(redis.set).toHaveBeenCalledTimes(1);
      const [key, value, ...opts] = redis.set.mock.calls[0] as [string, string, ...unknown[]];
      expect(typeof key).toBe('string');
      expect(key.startsWith('kf:oauth:zendesk:state:')).toBe(true);
      expect(value).toBeDefined();
      expect(opts).toEqual(expect.arrayContaining(['NX', 'EX', expect.any(Number)]));
      const ttlSeconds = opts[opts.indexOf('EX') + 1] as number;
      expect(ttlSeconds).toBeGreaterThanOrEqual(600);
      jest.restoreAllMocks();
    });

    it('happy path: verifyState returns parsed payload including subdomain', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      // We exercise verifyState indirectly via completeCallback; mock fetch to
      // return a token so the exchange step runs and payload is consumed.
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: 'zat-token', scope: 'read write' }),
      } as Response);
      const result = await svc.completeCallback('auth-code', state);
      // If verifyState failed it would have thrown; getting here proves it returned
      // the parsed payload including subdomain (used to return subdomain in result).
      expect(result.subdomain).toBe(SUBDOMAIN);
      jest.restoreAllMocks();
    });
  });

  // ─── completeCallback — code exchange + persistence ───────────────────────

  describe('completeCallback — code exchange + persistence', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('exchanges code, creates SecretRef + ConnectorInstance, emits event, returns instance id + subdomain', async () => {
      const { svc, secretRefService, instanceWrite, events } = build();
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            access_token: 'zat-real-oauth-token-1234',
            token_type: 'bearer',
            scope: 'read write',
          }),
      } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      const result = await svc.completeCallback('auth-code', state);

      expect(fetchSpy).toHaveBeenCalledWith(`https://${SUBDOMAIN}.zendesk.com/oauth/tokens`, expect.objectContaining({ method: 'POST' }));

      const kindMatcher: unknown = expect.stringContaining('GENERIC');
      const nameMatcher: unknown = expect.stringContaining('Zendesk OAuth —');
      expect(secretRefService.reissueActive).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({
          kind: kindMatcher,
          value: JSON.stringify({ accessToken: 'zat-real-oauth-token-1234' }),
          name: nameMatcher,
        }),
        USER,
        expect.anything(), // SVC-BUG-244 WS-E follow-up: the em threaded through the single txn
      );

      const metadataMatcher: unknown = expect.objectContaining({
        subdomain: SUBDOMAIN,
        grantedScopes: ['read', 'write'],
      });
      expect(instanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG,
          connectorId: CONNECTOR_ID,
          authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
          secretRefId: 'new-secret-id',
          enabled: true,
          metadata: metadataMatcher,
        }),
      );

      expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ source: 'zendesk-oauth', organizationId: ORG }));

      expect(result.connectorInstanceId).toBe('new-instance-id');
      expect(result.subdomain).toBe(SUBDOMAIN);
    });

    it('reconnect (existing instance): routes secret through reissueActive + updates the instance in place (no 500) — SVC-BUG-244', async () => {
      const { svc, secretRefService, instanceWrite, events } = build();
      // Simulate a prior connect: an instance already exists for (org, subdomain).
      instanceWrite.find.mockResolvedValue([
        { connectorId: CONNECTOR_ID, connectorInstanceId: 'existing-instance-id', secretRefId: 'old-secret-id', secretRef: { madeFor: SecretMadeForENUM.OAUTH }, name: `Zendesk — ${SUBDOMAIN}`, metadata: { oauthAccountId: SUBDOMAIN } },
      ]);
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: 'zat-reconnect-token', scope: 'read write' }),
      } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      const result = await svc.completeCallback('auth-code', state);

      // Secret rotated atomically via reissueActive (retires the prior active ref).
      expect(secretRefService.reissueActive).toHaveBeenCalledTimes(1);
      // Instance UPDATED in place — never a second INSERT that would collide on
      // UQ_connector_instances_org_name.
      expect(instanceWrite.create).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ source: 'zendesk-oauth' }));
      expect(result.connectorInstanceId).toBe('existing-instance-id');
    });

    it('throws ZENDESK_OAUTH_EXCHANGE_FAILED when Zendesk returns { error }', async () => {
      const { svc, secretRefService, instanceWrite } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ error: 'invalid_code', error_description: 'The code has expired.' }),
      } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('bad-code', state)).rejects.toMatchObject({ response: { code: 'ZENDESK_OAUTH_EXCHANGE_FAILED' } });
      expect(secretRefService.reissueActive).not.toHaveBeenCalled();
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('throws ZENDESK_OAUTH_EXCHANGE_FAILED when Zendesk returns { error } with no access_token', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ token_type: 'bearer' }), // no access_token, no error field
      } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('bad-code', state)).rejects.toMatchObject({ response: { code: 'ZENDESK_OAUTH_EXCHANGE_FAILED' } });
    });

    it('throws ZENDESK_OAUTH_EXCHANGE_FAILED when fetch returns non-2xx', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'ZENDESK_OAUTH_EXCHANGE_FAILED' } });
    });

    it('throws ZENDESK_CONNECTOR_NOT_SEEDED when Connector is not found', async () => {
      const { svc, connectorRead } = build();
      connectorRead.findOne.mockResolvedValue(null);
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: 'zat-token', scope: 'read write' }),
      } as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER, SUBDOMAIN));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'ZENDESK_CONNECTOR_NOT_SEEDED' } });
    });
  });
});
