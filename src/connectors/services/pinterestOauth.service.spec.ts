import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { Connector } from '@kineticflux/shared-dto';
import { PinterestOauthService } from './pinterestOauth.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const mockConnectorRead = { findOne: jest.fn() };
const mockInstanceWrite = {
  findOne: jest.fn<Promise<unknown>, [unknown]>(),
  create: jest.fn<unknown, [Record<string, unknown>]>(),
  save: jest.fn<Promise<unknown>, [unknown]>(),
  // SVC-BUG-244 WS-E follow-up: reissue + repoint now run in ONE txn on the instance
  // repo's EntityManager; delegate the em ops to the same findOne/create/save jest.fns.
  manager: {
    transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) =>
      cb({
        find: () => Promise.resolve([]),
        findOne: (_t: unknown, opts: unknown) => mockInstanceWrite.findOne(opts),
        create: (_t: unknown, obj: Record<string, unknown>) => mockInstanceWrite.create(obj),
        save: (e: unknown) => mockInstanceWrite.save(e),
      }),
    ),
  },
};
// OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
const mockSecretRefService = { reissueActive: fakeReissueActive(mockInstanceWrite.manager.transaction, { secretRefId: 'secret-1' }) };
const mockEvents = { emit: jest.fn() };
const mockRedis = { set: jest.fn() };

// Minimal fetch responses (the service only reads ok/status/json).
type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): void {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  for (const r of responses) fn.mockResolvedValueOnce(r as unknown as Response);
  global.fetch = fn;
}
const ORIGINAL_FETCH = global.fetch;

describe('PinterestOauthService', () => {
  let service: PinterestOauthService;

  const envVars: Record<string, string> = {
    PINTEREST_OAUTH_CLIENT_ID: 'test-client-id',
    PINTEREST_OAUTH_CLIENT_SECRET: 'test-client-secret',
    PINTEREST_OAUTH_STATE_SECRET: 'test-state-secret-that-is-long-enough',
    PINTEREST_OAUTH_REDIRECT_URI: 'https://app.kineticflux.com/connectors/pinterest/oauth/callback',
  };

  beforeAll(() => {
    Object.entries(envVars).forEach(([k, v]) => {
      process.env[k] = v;
    });
  });

  afterAll(() => {
    Object.keys(envVars).forEach((k) => {
      delete process.env[k];
    });
  });

  afterEach(() => {
    global.fetch = ORIGINAL_FETCH;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PinterestOauthService,
        { provide: getRepositoryToken(Connector, 'read'), useValue: mockConnectorRead },
        { provide: SecretRefService, useValue: mockSecretRefService },
        { provide: KFEventEmitterV2, useValue: mockEvents },
        { provide: IB_REDIS_CLIENT, useValue: mockRedis },
      ],
    }).compile();

    service = module.get<PinterestOauthService>(PinterestOauthService);
  });

  describe('isConfigured()', () => {
    it('returns true when all 4 env vars are set', () => {
      expect(service.isConfigured()).toBe(true);
    });

    it('returns false when CLIENT_ID is missing', () => {
      const saved = process.env.PINTEREST_OAUTH_CLIENT_ID;
      delete process.env.PINTEREST_OAUTH_CLIENT_ID;
      expect(service.isConfigured()).toBe(false);
      process.env.PINTEREST_OAUTH_CLIENT_ID = saved!;
    });
  });

  describe('buildAuthorizeUrl()', () => {
    it('returns a Pinterest authorize URL with correct params', () => {
      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      expect(url).toContain('https://www.pinterest.com/oauth/');
      expect(url).toContain('client_id=test-client-id');
      expect(url).toContain('response_type=code');
      // Scopes must be comma-delimited (Pinterest quirk)
      expect(url).toContain('user_accounts%3Aread');
      expect(url).toContain('state=');
    });

    it('throws ServiceUnavailableException when not configured', () => {
      const saved = process.env.PINTEREST_OAUTH_CLIENT_ID;
      delete process.env.PINTEREST_OAUTH_CLIENT_ID;
      expect(() => service.buildAuthorizeUrl('org-1', 'user-1')).toThrow(ServiceUnavailableException);
      process.env.PINTEREST_OAUTH_CLIENT_ID = saved!;
    });

    it('includes a state param that is HMAC-signed (body.sig format)', () => {
      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state');
      expect(state).toBeTruthy();
      // State format: base64url-body.hex-sig — must contain exactly one dot
      const parts = state!.split('.');
      expect(parts).toHaveLength(2);
      expect(parts[0].length).toBeGreaterThan(0);
      expect(parts[1]).toMatch(/^[0-9a-f]{64}$/); // HMAC-SHA256 = 32 bytes = 64 hex chars
    });
  });

  describe('completeCallback() — state verification', () => {
    it('rejects missing state', async () => {
      await expect(service.completeCallback('code', undefined as unknown as string)).rejects.toThrow(BadRequestException);
    });

    it('rejects tampered state (HMAC mismatch)', async () => {
      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;
      const tampered = state.slice(0, -4) + 'aaaa';
      await expect(service.completeCallback('code', tampered)).rejects.toThrow(BadRequestException);
    });

    it('rejects replayed state (Redis NX returns null)', async () => {
      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      // First call claims the nonce
      mockRedis.set.mockResolvedValueOnce(null); // NX failed — already consumed
      await expect(service.completeCallback('code', state)).rejects.toThrow(BadRequestException);
    });

    it('rejects expired state', async () => {
      // Build a state payload with an already-expired expiresAt
      const pastPayload = {
        organizationId: 'org-1',
        userId: 'user-1',
        nonce: 'abc123',
        expiresAt: Date.now() - 1000, // 1 second in the past
      };
      const body = Buffer.from(JSON.stringify(pastPayload)).toString('base64url');
      const sig = createHmac('sha256', envVars.PINTEREST_OAUTH_STATE_SECRET).update(`pinterest.${body}`).digest('hex');
      const expiredState = `${body}.${sig}`;
      await expect(service.completeCallback('code', expiredState)).rejects.toThrow(BadRequestException);
    });
  });

  describe('completeCallback() — code exchange failure', () => {
    it('throws BadRequestException when token exchange fails', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      // Mock a failed token exchange
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'invalid_grant', error_description: 'Code expired' }),
      });

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });

    it('throws when token exchange returns no access_token', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      stubFetch({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ error: 'some_error', error_description: 'No token' }),
      });

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });
  });

  describe('completeCallback() — post-exchange discovery', () => {
    it('extracts username from /v5/user_account and persists to metadata', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');
      mockConnectorRead.findOne.mockResolvedValueOnce({ connectorId: 'conn-1', vendor: 'pinterest' });
      mockInstanceWrite.findOne.mockResolvedValueOnce(null); // no existing instance → first-connect INSERT path
      mockInstanceWrite.create.mockReturnValueOnce({ name: 'Pinterest — testuser' });
      mockInstanceWrite.save.mockResolvedValueOnce({ connectorInstanceId: 'inst-1' });
      mockEvents.emit.mockResolvedValueOnce(undefined);

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      stubFetch(
        // First call: token exchange
        {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: 'pina_access_tok',
              refresh_token: 'pinr_refresh_tok',
              scope: 'user_accounts:read,boards:read',
              expires_in: 2592000,
            }),
        },
        // Second call: /v5/user_account
        {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              id: '2783136121146311751',
              username: 'testuser',
              account_type: 'BUSINESS',
            }),
        },
      );

      const result = await service.completeCallback('valid-code', state);
      expect(result.connectorInstanceId).toBe('inst-1');

      // Verify username was extracted and written to instance metadata
      const createArg = mockInstanceWrite.create.mock.calls[0][0] as { metadata?: { username?: unknown } };
      expect(createArg.metadata?.username).toBe('testuser');

      // Without it, the first run would renew a token that is good for a month (svc-1030-01).
      const { value } = mockSecretRefService.reissueActive.mock.calls[0][1];
      const { accessTokenExpiresAt } = JSON.parse(value) as { accessTokenExpiresAt: number };
      expect(Math.abs(accessTokenExpiresAt - Date.now() - 30 * 86_400_000)).toBeLessThan(60_000);
    });

    it('throws when /v5/user_account returns no username', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      stubFetch(
        {
          ok: true,
          status: 200,
          json: () => Promise.resolve({ access_token: 'tok', refresh_token: 'ref' }),
        },
        {
          ok: true,
          status: 200,
          json: () => Promise.resolve({ account_type: 'BUSINESS' }), // no username
        },
      );

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });
  });
});
