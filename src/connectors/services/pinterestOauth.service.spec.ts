import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { PinterestOauthService } from './pinterestOauth.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

const mockConnectorRead = { findOne: jest.fn() };
const mockInstanceWrite = { create: jest.fn(), save: jest.fn() };
const mockSecretRefRead = { findOne: jest.fn() };
const mockSecretRefService = { create: jest.fn() };
const mockEvents = { emit: jest.fn() };
const mockRedis = { set: jest.fn() };

describe('PinterestOauthService', () => {
  let service: PinterestOauthService;

  const envVars: Record<string, string> = {
    PINTEREST_OAUTH_CLIENT_ID: 'test-client-id',
    PINTEREST_OAUTH_CLIENT_SECRET: 'test-client-secret',
    PINTEREST_OAUTH_STATE_SECRET: 'test-state-secret-that-is-long-enough',
    PINTEREST_OAUTH_REDIRECT_URI: 'https://app.kineticflux.com/connectors/pinterest/oauth/callback',
  };

  beforeAll(() => {
    Object.entries(envVars).forEach(([k, v]) => { process.env[k] = v; });
  });

  afterAll(() => {
    Object.keys(envVars).forEach((k) => { delete process.env[k]; });
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PinterestOauthService,
        { provide: getRepositoryToken(Connector, 'read'), useValue: mockConnectorRead },
        { provide: getRepositoryToken(ConnectorInstance), useValue: mockInstanceWrite },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: mockSecretRefRead },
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
      await expect(service.completeCallback('code', undefined as unknown as string)).rejects.toThrow(
        BadRequestException,
      );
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
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createHmac } = require('node:crypto') as typeof import('node:crypto');
      const sig = createHmac('sha256', envVars.PINTEREST_OAUTH_STATE_SECRET).update(body).digest('hex');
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
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'Code expired' }),
      }) as unknown as typeof fetch;

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });

    it('throws when token exchange returns no access_token', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ error: 'some_error', error_description: 'No token' }),
      }) as unknown as typeof fetch;

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });
  });

  describe('completeCallback() — post-exchange discovery', () => {
    it('extracts username from /v5/user_account and persists to metadata', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');
      mockConnectorRead.findOne.mockResolvedValueOnce({ connectorId: 'conn-1', vendor: 'pinterest' });
      mockSecretRefService.create.mockResolvedValueOnce({ secretRefId: 'secret-1' });
      mockInstanceWrite.create.mockReturnValueOnce({ name: 'Pinterest — testuser' });
      mockInstanceWrite.save.mockResolvedValueOnce({ connectorInstanceId: 'inst-1' });
      mockEvents.emit.mockResolvedValueOnce(undefined);

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      global.fetch = jest.fn()
        // First call: token exchange
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'pina_access_tok',
            refresh_token: 'pinr_refresh_tok',
            scope: 'user_accounts:read,boards:read',
            expires_in: 2592000,
          }),
        })
        // Second call: /v5/user_account
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            username: 'testuser',
            account_type: 'BUSINESS',
          }),
        }) as unknown as typeof fetch;

      const result = await service.completeCallback('valid-code', state);
      expect(result.connectorInstanceId).toBe('inst-1');

      // Verify username was extracted and written to instance metadata
      expect(mockInstanceWrite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ username: 'testuser' }),
        }),
      );
    });

    it('throws when /v5/user_account returns no username', async () => {
      mockRedis.set.mockResolvedValueOnce('OK');

      const url = service.buildAuthorizeUrl('org-1', 'user-1');
      const parsed = new URL(url);
      const state = parsed.searchParams.get('state')!;

      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'tok', refresh_token: 'ref' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ account_type: 'BUSINESS' }), // no username
        }) as unknown as typeof fetch;

      await expect(service.completeCallback('some-code', state)).rejects.toThrow(BadRequestException);
    });
  });
});
