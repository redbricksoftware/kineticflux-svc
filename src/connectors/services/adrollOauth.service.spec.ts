import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { AdrollOauthService } from './adrollOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ADVERTISABLE_EID = 'ADROLL_EID_12345678901234';
const ADVERTISABLE_NAME = 'Test Advertisable';

const ENV_KEYS = ['ADROLL_CLIENT_ID', 'ADROLL_CLIENT_SECRET', 'ADROLL_OAUTH_STATE_SECRET', 'ADROLL_OAUTH_REDIRECT_URI'] as const;

const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.ADROLL_CLIENT_ID = overrides.ADROLL_CLIENT_ID ?? 'adroll-client-id';
  process.env.ADROLL_CLIENT_SECRET = overrides.ADROLL_CLIENT_SECRET ?? 'adroll-client-secret';
  process.env.ADROLL_OAUTH_STATE_SECRET = overrides.ADROLL_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.ADROLL_OAUTH_REDIRECT_URI = overrides.ADROLL_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/connectors/adroll/oauth/callback';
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'adroll' }),
  } as unknown as Repository<Connector>;

  const instanceCreate = jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({
    ...d,
    connectorInstanceId: 'new-instance-id',
  }));
  const instanceWrite = {
    findOne: jest.fn().mockResolvedValue(null), // default: no existing instance (first-connect INSERT path)
    create: instanceCreate,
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
  const secretRefCreate = fakeReissueActive(instanceWrite.manager.transaction, {
    secretRefId: 'new-secret-id',
    name: `AdRoll OAuth — ${ADVERTISABLE_NAME}`,
  });
  const secretRefService = { reissueActive: secretRefCreate } as unknown as SecretRefService;

  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
  };

  const svc = new AdrollOauthService(connectorRead, instanceWrite, secretRefService, events, redis as unknown as Redis);
  return {
    svc,
    connectorRead,
    instanceWrite,
    instanceCreate,
    secretRefService,
    secretRefCreate,
    events,
    redis,
  };
}

// ─── Helpers to mint a valid state token ──────────────────────────────────────

function mintState(payload: { organizationId: string; userId: string; nonce?: string; expiresAt?: number }): string {
  const stateSecret = process.env.ADROLL_OAUTH_STATE_SECRET!;
  const body = Buffer.from(
    JSON.stringify({
      organizationId: payload.organizationId,
      userId: payload.userId,
      nonce: payload.nonce ?? 'test-nonce-hex-here-1234',
      expiresAt: payload.expiresAt ?? Date.now() + 9 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', stateSecret).update(`adroll.${body}`).digest('hex');
  return `${body}.${sig}`;
}

describe('AdrollOauthService', () => {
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
    it('returns a URL pointing to services.adroll.com/auth/authorize', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      expect(url).toContain('https://services.adroll.com/auth/authorize');
    });

    it('includes the required OAuth params', () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('adroll-client-id');
      expect(url.searchParams.get('redirect_uri')).toContain('adroll/oauth/callback');
      expect(url.searchParams.get('scope')).toBe('all');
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
      const expiredState = mintState({
        organizationId: ORG,
        userId: USER,
        expiresAt: Date.now() - 1000,
      });
      await expect(svc.completeCallback('code', expiredState)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException (OAUTH_STATE_REPLAYED) when nonce already claimed', async () => {
      const { svc, redis } = build();
      // Simulate nonce already claimed: Redis set returns null (NX failed)
      redis.set.mockResolvedValue(null);
      const validState = mintState({ organizationId: ORG, userId: USER });

      // fetch must NOT be reached: state validation (incl. the single-use nonce
      // claim) gates ALL downstream I/O, so the replay is rejected before any
      // code exchange. Install a tracking mock and assert it stays untouched —
      // this enforces the ordering invariant against a future refactor that
      // might move the nonce claim after exchangeCode (adroll-secrev P3).
      const fetchSpy = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
      global.fetch = fetchSpy;

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'OAUTH_STATE_REPLAYED' },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ─── completeCallback — code exchange ──────────────────────────────────────

  describe('completeCallback — code exchange failure', () => {
    it('throws BadRequestException when token endpoint returns 400', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch({
        ok: false,
        json: () => Promise.resolve({ error: 'invalid_grant' }),
      });

      await expect(svc.completeCallback('bad-code', validState)).rejects.toMatchObject({
        response: { code: 'ADROLL_OAUTH_EXCHANGE_FAILED' },
      });
    });

    it('throws BadRequestException when tokens lack refresh_token', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at-only' }), // no refresh_token
      });

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'ADROLL_OAUTH_MISSING_REFRESH_TOKEN' },
      });
    });
  });

  // ─── completeCallback — advertisable discovery ────────────────────────────

  describe('completeCallback — advertisable discovery', () => {
    it('throws ADROLL_OAUTH_NO_ADVERTISABLES when API returns empty list', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch(
        {
          // exchangeCode
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'all' }),
        },
        {
          // fetchPrimaryAdvertisable — empty results
          ok: true,
          json: () => Promise.resolve({ data: { results: [] } }),
        },
      );

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'ADROLL_OAUTH_NO_ADVERTISABLES' },
      });
    });

    it('throws ADROLL_OAUTH_INVALID_ADVERTISABLE when EID is missing', async () => {
      const { svc } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch(
        {
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'all' }),
        },
        {
          // Returns advertisable without EID
          ok: true,
          json: () => Promise.resolve({ data: { results: [{ name: 'No EID' }] } }),
        },
      );

      await expect(svc.completeCallback('code', validState)).rejects.toMatchObject({
        response: { code: 'ADROLL_OAUTH_INVALID_ADVERTISABLE' },
      });
    });

    it('creates ConnectorInstance with advertisableEid in metadata on success', async () => {
      const { svc, instanceCreate, secretRefCreate } = build();
      const validState = mintState({ organizationId: ORG, userId: USER });

      stubFetch(
        {
          ok: true,
          json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', scope: 'all' }),
        },
        {
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                results: [{ eid: ADVERTISABLE_EID, name: ADVERTISABLE_NAME }],
              },
            }),
        },
      );

      const result = await svc.completeCallback('good-code', validState);

      expect(result.connectorInstanceId).toBeTruthy();
      expect(secretRefCreate).toHaveBeenCalledWith(ORG, expect.objectContaining({ kind: 'GENERIC' }), USER, expect.any(Function));
      expect(instanceCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG,
          authType: 'ADROLL_OAUTH2',
          metadata: expect.objectContaining({
            advertisableEid: ADVERTISABLE_EID,
            advertisableName: ADVERTISABLE_NAME,
            clientId: 'adroll-client-id',
          }) as Record<string, unknown>,
        }),
      );
    });
  });
});
