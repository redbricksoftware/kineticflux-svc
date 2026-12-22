import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { XeroOauthService } from './xeroOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TENANT_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const ENV_KEYS = ['XERO_OAUTH_CLIENT_ID', 'XERO_OAUTH_CLIENT_SECRET', 'XERO_OAUTH_STATE_SECRET', 'XERO_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.XERO_OAUTH_CLIENT_ID = overrides.XERO_OAUTH_CLIENT_ID ?? 'xero-client-id';
  process.env.XERO_OAUTH_CLIENT_SECRET = overrides.XERO_OAUTH_CLIENT_SECRET ?? 'xero-client-secret';
  process.env.XERO_OAUTH_STATE_SECRET = overrides.XERO_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.XERO_OAUTH_REDIRECT_URI = overrides.XERO_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/xero/oauth/callback';
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

// Minimal fetch responses (only `ok` + `json` are read by the service under test).
type FetchStubResponse = Pick<Response, 'ok'> & { json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): void {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  if (responses.length === 1) {
    fn.mockResolvedValue(responses[0] as unknown as Response);
  } else {
    for (const r of responses) fn.mockResolvedValueOnce(r as unknown as Response);
  }
  global.fetch = fn;
}
const ORIGINAL_FETCH = global.fetch;

function build() {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'xero' }),
  } as unknown as Repository<Connector>;

  const instanceWrite = {
    findOne: jest.fn().mockResolvedValue(null), // default: no existing instance (create path)
    create: jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({
      ...d,
      connectorInstanceId: 'new-instance-id',
    })),
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
    // SVC-BUG-244 WS-E follow-up: the reissue + instance repoint now run in ONE txn on
    // the instance repo's EntityManager; delegate the em ops to the same jest.fns.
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
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: `Xero OAuth — ${TENANT_ID}` }),
  } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  // ConfigService reads live process.env at call time (no cache), so the env
  // vars set by setEnv() resolve through it exactly as before.
  const svc = new XeroOauthService(connectorRead, instanceWrite, secretRefService, events, redis as unknown as Redis, new ConfigService());
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

// ─── Helpers to mint a valid state token ──────────────────────────────────────

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.XERO_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`xero.${body}`).digest('hex');
  return `${body}.${sig}`;
}

describe('XeroOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => {
    restoreEnv();
    global.fetch = ORIGINAL_FETCH;
  });

  // ─── isConfigured ──────────────────────────────────────────────────────────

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

  // ─── buildAuthorizeUrl ─────────────────────────────────────────────────────

  describe('buildAuthorizeUrl', () => {
    it('returns a URL pointing to login.xero.com/identity/connect/authorize', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      expect(url).toContain('https://login.xero.com/identity/connect/authorize');
    });

    it('includes the required OAuth params', () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('xero-client-id');
      expect(url.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/connectors/xero/oauth/callback');
      expect(url.searchParams.get('scope')).toContain('offline_access');
      expect(url.searchParams.get('scope')).toContain('accounting.transactions');
      expect(url.searchParams.get('state')).toBeTruthy();
    });

    it('throws ServiceUnavailableException when not configured', () => {
      restoreEnv();
      for (const k of ENV_KEYS) delete process.env[k];
      const { svc } = build();
      expect(() => svc.buildAuthorizeUrl(ORG, USER)).toThrow(ServiceUnavailableException);
    });
  });

  // ─── completeCallback — state validation ───────────────────────────────────

  describe('completeCallback — state validation', () => {
    it('throws BadRequestException when state is missing', async () => {
      const { svc } = build();
      await expect(svc.completeCallback('some-code', '')).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when state signature is wrong', async () => {
      const { svc } = build();
      const tamperedState = mintState({ organizationId: ORG, userId: USER }) + 'tampered';
      await expect(svc.completeCallback('code', tamperedState)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when state is expired', async () => {
      const { svc } = build();
      const expiredState = mintState({ organizationId: ORG, userId: USER, expiresAt: Date.now() - 1000 });
      await expect(svc.completeCallback('code', expiredState)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException (OAUTH_STATE_REPLAYED) when nonce already claimed', async () => {
      const { svc, redis } = build();
      // Simulate nonce already claimed: Redis set returns null (NX failed).
      // verifyState() checks the nonce via claimStateNonce() BEFORE any network
      // call, so no fetch stub is needed — the exception fires entirely within
      // verifyState (svc-14-F5: prior stub was dead code masking the check order).
      redis.set.mockResolvedValue(null);
      const validState = mintState({ organizationId: ORG, userId: USER });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'OAUTH_STATE_REPLAYED' },
      });
    });
  });

  // ─── tenantId UUID validation ──────────────────────────────────────────────

  describe('tenant ID validation', () => {
    it('rejects invalid UUID format from /connections', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch(
        {
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'offline_access' }),
        },
        {
          // fetchTenantId — returns malformed tenantId
          ok: true,
          json: () => Promise.resolve([{ tenantId: 'not-a-uuid', tenantType: 'ORGANISATION' }]),
        },
      );

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'XERO_OAUTH_INVALID_TENANT_ID' },
      });
    });

    it('throws XERO_OAUTH_NO_TENANTS when no ORGANISATION-type tenants', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch(
        {
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'offline_access' }),
        },
        {
          ok: true,
          json: () => Promise.resolve([{ tenantId: TENANT_ID, tenantType: 'PRACTICE' }]),
        },
      );

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'XERO_OAUTH_NO_TENANTS' },
      });
    });
  });
});
