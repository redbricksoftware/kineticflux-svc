import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance, ConnectorAuthTypeENUM, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { createHmac } from 'node:crypto';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { SlackOauthService } from './slackOauth.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/**
 * Mint an HMAC-signed state token directly (mirrors the service's private
 * mintState) so a test can omit/forge the `nonce` field.
 */
function signState(payloadObj: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = createHmac('sha256', process.env.SLACK_OAUTH_STATE_SECRET!).update(`slack.${body}`).digest('hex');
  return `${body}.${sig}`;
}

const ENV_BACKUP: Record<string, string | undefined> = {};
const ENV_KEYS = ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_OAUTH_STATE_SECRET', 'SLACK_OAUTH_REDIRECT_URI', 'WEB_ORIGIN'] as const;

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.SLACK_CLIENT_ID = overrides.SLACK_CLIENT_ID ?? '12345.67890';
  process.env.SLACK_CLIENT_SECRET = overrides.SLACK_CLIENT_SECRET ?? 'shh-its-a-secret';
  process.env.SLACK_OAUTH_STATE_SECRET = overrides.SLACK_OAUTH_STATE_SECRET ?? 'a'.repeat(64);
  process.env.SLACK_OAUTH_REDIRECT_URI = overrides.SLACK_OAUTH_REDIRECT_URI ?? 'https://kineticflux.test/api/connectors/slack/oauth/callback';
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
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'slack' }),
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

  const em = {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((_cls: unknown, d: Partial<ConnectorInstance>) => d),
    save: jest.fn((e: Partial<ConnectorInstance>) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-instance-id' })),
  };
  const instanceWrite = { manager: { transaction: jest.fn((cb: (m: unknown) => Promise<unknown>) => cb(em)) } };
  const secretRefService = {
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id', name: 'Slack OAuth — Acme (T123)' }),
  };

  const svc = new SlackOauthService(connectorRead as unknown as Repository<Connector>, secretRefService as unknown as SecretRefService, events as unknown as KFEventEmitterV2, redis as unknown as Redis);
  return { svc, connectorRead, secretRefService, events, redis, em };
}

describe('SlackOauthService', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  describe('isConfigured', () => {
    it('returns true when all four env vars are set', () => {
      const { svc } = build();
      expect(svc.isConfigured()).toBe(true);
    });

    it('returns false when SLACK_CLIENT_ID is missing', () => {
      clearEnv();
      setEnv({ SLACK_CLIENT_SECRET: 'x', SLACK_OAUTH_STATE_SECRET: 'y'.repeat(64), SLACK_OAUTH_REDIRECT_URI: 'https://x.test/cb' });
      delete process.env.SLACK_CLIENT_ID;
      const { svc } = build();
      expect(svc.isConfigured()).toBe(false);
    });
  });

  describe('buildAuthorizeUrl', () => {
    it('builds a slack.com/oauth/v2/authorize URL with client_id, scope, redirect_uri, state', () => {
      const { svc } = build();
      const url = svc.buildAuthorizeUrl(ORG, USER);
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('https://slack.com/oauth/v2/authorize');
      expect(parsed.searchParams.get('client_id')).toBe('12345.67890');
      expect(parsed.searchParams.get('scope')).toContain('chat:write');
      expect(parsed.searchParams.get('redirect_uri')).toBe('https://kineticflux.test/api/connectors/slack/oauth/callback');
      expect(parsed.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]+\.[a-f0-9]+$/);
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
      const tampered = goodState.replace(/[a-f0-9]$/, (last) => (last === '0' ? '1' : '0')); // always another last hex char
      await expect(svc.completeCallback('code', tampered)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects when state was signed by a different secret', async () => {
      const { svc } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const goodState = url.searchParams.get('state')!;
      // Rotate the secret — old state should now fail verification.
      process.env.SLACK_OAUTH_STATE_SECRET = 'b'.repeat(64);
      await expect(svc.completeCallback('code', goodState)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_INVALID' } });
    });

    it('rejects a validly-signed state whose nonce is missing (typeof guard, sec C2)', async () => {
      const { svc } = build();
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
      const { svc, redis } = build();
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      redis.set.mockResolvedValueOnce(null);
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'OAUTH_STATE_REPLAYED' } });
    });

    it('claims the nonce via SET NX with a TTL covering STATE_TTL_MS (audit svc-Vuln-4)', async () => {
      const { svc, redis } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 502, text: () => Promise.resolve(''), json: () => Promise.resolve({}) } as unknown as Response);
      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toBeDefined();
      expect(redis.set).toHaveBeenCalledTimes(1);
      const [key, value, ...opts] = redis.set.mock.calls[0] as [string, string, ...unknown[]];
      expect(typeof key).toBe('string');
      expect(key.startsWith('kf:oauth:slack:state:')).toBe(true);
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

    it('exchanges the code, creates a SecretRef + ConnectorInstance, returns the new instance id', async () => {
      const { svc, secretRefService, em, events } = build();
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            access_token: 'xoxb-real-bot-token-1234',
            team: { id: 'T123', name: 'Acme Inc' },
            bot_user_id: 'U-BOT',
            scope: 'chat:write,chat:write.public',
          }),
      } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      const result = await svc.completeCallback('auth-code', state);

      expect(fetchSpy).toHaveBeenCalledWith('https://slack.com/api/oauth.v2.access', expect.objectContaining({ method: 'POST' }));
      const nameMatcher: unknown = expect.stringContaining('Slack OAuth — Acme Inc');
      // svc-040-01: the envelope of a pasted bot token, which the resolver can read.
      expect(secretRefService.reissueActive).toHaveBeenCalledWith(ORG, expect.objectContaining({ value: JSON.stringify({ botToken: 'xoxb-real-bot-token-1234' }), name: nameMatcher }), USER, expect.any(Function));
      const metadataMatcher: unknown = expect.objectContaining({ workspaceId: 'T123', workspaceName: 'Acme Inc', botUserId: 'U-BOT' });
      // Instance name now includes workspaceId suffix to avoid collision on reconnect (svc-14-F1).
      expect(em.create).toHaveBeenCalledWith(
        ConnectorInstance,
        expect.objectContaining({
          organizationId: ORG,
          connectorId: CONNECTOR_ID,
          name: 'Slack — Acme Inc (T123)',
          authType: ConnectorAuthTypeENUM.BOT_TOKEN,
          secretRefId: 'new-secret-id',
          enabled: true,
          metadata: metadataMatcher,
        }),
      );
      expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ source: 'slack-oauth' }));
      expect(result.connectorInstanceId).toBe('new-instance-id');
      expect(result.workspaceName).toBe('Acme Inc');
    });

    it('throws SLACK_OAUTH_EXCHANGE_FAILED when Slack returns ok=false', async () => {
      const { svc, secretRefService, em } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: false, error: 'invalid_code' }),
      } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('bad-code', state)).rejects.toMatchObject({ response: { code: 'SLACK_OAUTH_EXCHANGE_FAILED' } });
      expect(secretRefService.reissueActive).not.toHaveBeenCalled();
      expect(em.save).not.toHaveBeenCalled();
    });

    it('throws SLACK_OAUTH_EXCHANGE_FAILED when fetch returns non-2xx', async () => {
      const { svc } = build();
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 502, json: () => Promise.resolve({}) } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      await expect(svc.completeCallback('code', state)).rejects.toMatchObject({ response: { code: 'SLACK_OAUTH_EXCHANGE_FAILED' } });
    });

    it('updates in place (upsert) when reconnecting the same Slack workspace — emits connectorInstance.updated (svc-14-F1)', async () => {
      const { svc, events, em } = build();
      // Simulate an existing instance for this workspace.
      const existingInstance: Partial<ConnectorInstance> = {
        connectorInstanceId: 'existing-id',
        secretRefId: 'old-secret-id',
        secretRef: { madeFor: SecretMadeForENUM.OAUTH } as SecretRef,
        enabled: true,
        connectorId: CONNECTOR_ID,
        metadata: { workspaceId: 'T123', oauthAccountId: 'T123' },
      };
      em.find.mockResolvedValue([existingInstance]); // read twice: to lock the rows, then with their secrets

      jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            access_token: 'xoxb-new-rotated-token',
            team: { id: 'T123', name: 'Acme Inc' },
            bot_user_id: 'U-BOT',
            scope: 'chat:write',
          }),
      } as unknown as Response);

      const url = new URL(svc.buildAuthorizeUrl(ORG, USER));
      const state = url.searchParams.get('state')!;
      const result = await svc.completeCallback('auth-code', state);

      // Existing instance should be saved, not created again.
      expect(em.create).not.toHaveBeenCalled();
      expect(em.save).toHaveBeenCalledWith(expect.objectContaining({ connectorInstanceId: 'existing-id', authType: ConnectorAuthTypeENUM.BOT_TOKEN }));
      // Event must be connector_instance.updated, NOT .created.
      expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ source: 'slack-oauth' }));
      expect(events.emit).not.toHaveBeenCalledWith('connector_instance.created', expect.anything());
      expect(result.connectorInstanceId).toBe('existing-id');
    });
  });
});
