import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { ZoomOauthService } from './zoomOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ZOOM_USER_ID = 'KDcmVqTmQAK9e3p4d6vl3A';
const ZOOM_ACCOUNT_ID = 'abc12345AccountId';

const ENV_KEYS = ['ZOOM_OAUTH_CLIENT_ID', 'ZOOM_OAUTH_CLIENT_SECRET', 'ZOOM_OAUTH_STATE_SECRET', 'ZOOM_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.ZOOM_OAUTH_CLIENT_ID = overrides.ZOOM_OAUTH_CLIENT_ID ?? 'zoom-client-id';
  process.env.ZOOM_OAUTH_CLIENT_SECRET = overrides.ZOOM_OAUTH_CLIENT_SECRET ?? 'zoom-client-secret';
  process.env.ZOOM_OAUTH_STATE_SECRET = overrides.ZOOM_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.ZOOM_OAUTH_REDIRECT_URI = overrides.ZOOM_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/zoom/oauth/callback';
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'zoom' }),
  };

  const instanceWrite = {
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null), // default: no existing instance (create path)
    create: jest.fn<unknown, [Partial<ConnectorInstance>]>().mockImplementation((d: Partial<ConnectorInstance>) => ({
      ...d,
      connectorInstanceId: 'new-instance-id',
    })),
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
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: `Zoom OAuth — ${ZOOM_USER_ID}` }),
  };

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new ZoomOauthService(
    connectorRead as unknown as Repository<Connector>,
    secretRefService as unknown as SecretRefService,
    events as unknown as KFEventEmitterV2,
    redis as unknown as Redis,
    // ConfigService reads live process.env at call time (no cache), so the
    // env vars set by setEnv() resolve through it exactly as before.
    new ConfigService(),
  );
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

// ─── Helpers to mint a valid state token ──────────────────────────────────────

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.ZOOM_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`zoom.${body}`).digest('hex');
  return `${body}.${sig}`;
}

describe('ZoomOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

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
    it('returns a URL pointing to zoom.us/oauth/authorize', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      expect(url).toContain('https://zoom.us/oauth/authorize');
    });

    it('includes the required OAuth params', () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('zoom-client-id');
      expect(url.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/connectors/zoom/oauth/callback');
      expect(url.searchParams.get('scope')).toContain('meeting:read');
      expect(url.searchParams.get('scope')).toContain('user:read');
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
      // Simulate nonce already claimed: Redis set returns null (NX failed)
      redis.set.mockResolvedValue(null);
      const validState = mintState({ organizationId: ORG, userId: USER });

      // Mock fetch so exchange doesn't fail before we get to the Redis check
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'user:read meeting:read' }),
      });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'OAUTH_STATE_REPLAYED' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });
  });

  // ─── completeCallback — identity discovery ─────────────────────────────────

  describe('completeCallback — identity discovery', () => {
    it('throws ZOOM_OAUTH_MISSING_USER_ID when /v2/users/me returns no id', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'user:read' }),
        })
        .mockResolvedValueOnce({
          // fetchUserIdentity — no id
          ok: true,
          json: () => Promise.resolve({ email: 'user@example.com', account_id: ZOOM_ACCOUNT_ID }),
        });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'ZOOM_OAUTH_MISSING_USER_ID' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });

    it('throws ZOOM_OAUTH_MISSING_USER_ID when /v2/users/me returns 401', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'user:read' }),
        })
        .mockResolvedValueOnce({
          // fetchUserIdentity — 401
          ok: false,
          status: 401,
          json: () => Promise.resolve({ code: 124, message: 'Invalid access token.' }),
        });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'ZOOM_OAUTH_MISSING_USER_ID' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });

    it('happy path — creates SecretRef + ConnectorInstance with userId + accountId', async () => {
      const { svc, instanceWrite, secretRefService } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'user:read meeting:read' }),
        })
        .mockResolvedValueOnce({
          // fetchUserIdentity
          ok: true,
          json: () => Promise.resolve({ id: ZOOM_USER_ID, account_id: ZOOM_ACCOUNT_ID, email: 'user@example.com' }),
        });

      const result = await svc.completeCallback('code', validState);
      expect(result).toHaveProperty('connectorInstanceId');
      expect(secretRefService.reissueActive).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({
          value: JSON.stringify({ accessToken: 'at', refreshToken: 'rt' }),
        }),
        USER,
        expect.anything(), // SVC-BUG-244 WS-E follow-up: the em threaded through the single txn
      );
      const metadataMatcher: unknown = expect.objectContaining({ userId: ZOOM_USER_ID, accountId: ZOOM_ACCOUNT_ID });
      expect(instanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          authType: 'ZOOM_OAUTH2',
          metadata: metadataMatcher,
        }),
      );

      delete (global as { fetch?: unknown }).fetch;
    });
  });
});
