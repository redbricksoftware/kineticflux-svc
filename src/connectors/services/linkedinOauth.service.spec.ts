import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { LinkedinOauthService } from './linkedinOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const PERSON_ID = 'abc123XYZ';

const ENV_KEYS = ['LINKEDIN_OAUTH_CLIENT_ID', 'LINKEDIN_OAUTH_CLIENT_SECRET', 'LINKEDIN_OAUTH_STATE_SECRET', 'LINKEDIN_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.LINKEDIN_OAUTH_CLIENT_ID = overrides.LINKEDIN_OAUTH_CLIENT_ID ?? 'linkedin-client-id';
  process.env.LINKEDIN_OAUTH_CLIENT_SECRET = overrides.LINKEDIN_OAUTH_CLIENT_SECRET ?? 'linkedin-client-secret';
  process.env.LINKEDIN_OAUTH_STATE_SECRET = overrides.LINKEDIN_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.LINKEDIN_OAUTH_REDIRECT_URI = overrides.LINKEDIN_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/linkedin/oauth/callback';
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'linkedin' }),
  };

  const instanceWrite = {
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null), // default: no existing instance (first-connect INSERT path)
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
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: `LinkedIn OAuth — ${PERSON_ID}` }),
  };

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new LinkedinOauthService(connectorRead as unknown as Repository<Connector>, secretRefService as unknown as SecretRefService, events as unknown as KFEventEmitterV2, redis as unknown as Redis);
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

// ─── Helpers to mint a valid state token ──────────────────────────────────────

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.LINKEDIN_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`linkedin.${body}`).digest('hex');
  return `${body}.${sig}`;
}

describe('LinkedinOauthService', () => {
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
    it('returns a URL pointing to linkedin.com/oauth/v2/authorization', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      expect(url).toContain('https://www.linkedin.com/oauth/v2/authorization');
    });

    it('includes the required OAuth params', () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('linkedin-client-id');
      expect(url.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/connectors/linkedin/oauth/callback');
      expect(url.searchParams.get('scope')).toContain('openid');
      expect(url.searchParams.get('scope')).toContain('w_member_social');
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
      redis.set.mockResolvedValue(null);
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at', scope: 'openid profile email w_member_social' }),
      });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'OAUTH_STATE_REPLAYED' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });
  });

  // ─── completeCallback — identity discovery ─────────────────────────────────

  describe('completeCallback — identity discovery', () => {
    it('throws LINKEDIN_OAUTH_NO_PERSON_ID when userinfo returns no sub', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', scope: 'openid profile' }),
        })
        .mockResolvedValueOnce({
          // fetchPersonId — missing sub
          ok: true,
          json: () => Promise.resolve({ name: 'Test User', email: 'test@example.com' }),
        });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'LINKEDIN_OAUTH_NO_PERSON_ID' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });

    it('throws LINKEDIN_OAUTH_USERINFO_FAILED when /v2/userinfo returns 401', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', scope: 'openid' }),
        })
        .mockResolvedValueOnce({
          // fetchPersonId — 401
          ok: false,
          status: 401,
        });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'LINKEDIN_OAUTH_USERINFO_FAILED' },
      });

      delete (global as { fetch?: unknown }).fetch;
    });

    it('happy path: extracts personId from urn:li:person: prefix and creates instance', async () => {
      const { svc, instanceWrite, secretRefService } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at-value', scope: 'openid profile email w_member_social' }),
        })
        .mockResolvedValueOnce({
          // fetchPersonId
          ok: true,
          json: () => Promise.resolve({ sub: `urn:li:person:${PERSON_ID}`, name: 'Test User', email: 'test@example.com' }),
        });

      const result = await svc.completeCallback('code', validState);
      expect(result.connectorInstanceId).toBeTruthy();

      // Verify secretRefService received the accessToken in the value JSON
      const valueMatcher: unknown = expect.stringContaining('at-value');
      expect(secretRefService.reissueActive).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({
          value: valueMatcher,
        }),
        USER,
        expect.anything(), // SVC-BUG-244 WS-E follow-up: the em threaded through the single txn
      );

      const { value } = secretRefService.reissueActive.mock.calls[0][1];
      const { accessTokenExpiresAt } = JSON.parse(value) as { accessTokenExpiresAt: number };
      expect(Math.abs(accessTokenExpiresAt - Date.now() - 60 * 86_400_000)).toBeLessThan(60_000);
      // Without a refresh token the sign-in ends with the access token (svc-1030-01).
      expect((instanceWrite.create.mock.calls as Array<[{ metadata: { signInEndsAt: string } }]>)[0][0].metadata.signInEndsAt).toBe(new Date(accessTokenExpiresAt).toISOString());

      // Verify instance metadata has personId
      const metadataMatcher: unknown = expect.objectContaining({ personId: PERSON_ID });
      expect(instanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: metadataMatcher,
        }),
      );

      delete (global as { fetch?: unknown }).fetch;
    });

    it('strips urn:li:person: prefix from sub correctly', async () => {
      const { svc, instanceWrite } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });
      const rawSub = 'urn:li:person:somePersonId123';

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', scope: 'openid' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ sub: rawSub }),
        });

      await svc.completeCallback('code', validState);

      const strippedMetadataMatcher: unknown = expect.objectContaining({ personId: 'somePersonId123' });
      expect(instanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: strippedMetadataMatcher,
        }),
      );

      delete (global as { fetch?: unknown }).fetch;
    });
  });
});
