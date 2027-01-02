import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ZohoTokenService } from './zohoToken.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

const MOCK_CLIENT_ID = 'test-client-id';
const MOCK_CLIENT_SECRET = 'test-client-secret-must-not-appear-in-errors';
const MOCK_REFRESH_TOKEN = 'test-refresh-token-must-not-appear-in-errors';
const MOCK_ACCESS_TOKEN = '1000.minted-access-token.xyz';
const MOCK_CONNECTOR_INSTANCE_ID = 'ci-zoho-001';
const MOCK_API_DOMAIN = 'https://www.zohoapis.com';

const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
};

describe('ZohoTokenService', () => {
  let service: ZohoTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ZohoTokenService, { provide: IB_REDIS_CLIENT, useValue: mockRedis }],
    }).compile();

    service = module.get(ZohoTokenService);
    fetchSpy = jest.spyOn(global, 'fetch');
    mockRedis.get.mockReset();
    mockRedis.set.mockReset();
    mockRedis.get.mockResolvedValue(null); // default: cache miss
    mockRedis.set.mockResolvedValue('OK');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('tokenEndpoint', () => {
    it('maps com to accounts.zoho.com/oauth/v2/token', () => {
      expect(service.tokenEndpoint('com')).toBe('https://accounts.zoho.com/oauth/v2/token');
    });

    it('Canada has another domain than the rest (runner-145-08)', () => {
      expect(service.tokenEndpoint('ca')).toBe('https://accounts.zohocloud.ca/oauth/v2/token');
    });

    it('maps eu to accounts.zoho.eu/oauth/v2/token', () => {
      expect(service.tokenEndpoint('eu')).toBe('https://accounts.zoho.eu/oauth/v2/token');
    });

    it('returns undefined for unknown dataCenter', () => {
      expect(service.tokenEndpoint('us')).toBeUndefined();
    });
  });

  describe('mintAndCache — cache miss → mint → cache write', () => {
    it('mints a fresh token and caches it when Redis returns null', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            access_token: MOCK_ACCESS_TOKEN,
            expires_in: 3600,
            api_domain: MOCK_API_DOMAIN,
          }),
      });

      const result = await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      expect(result.apiDomain).toBe(MOCK_API_DOMAIN);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Verify the request went to accounts.zoho.com.
      const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://accounts.zoho.com/oauth/v2/token');

      // Secrets must NOT appear in the URL.
      expect(url).not.toContain(MOCK_CLIENT_SECRET);
      expect(url).not.toContain(MOCK_REFRESH_TOKEN);

      // Verify Redis was written with the token.
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`^zoho:token:${MOCK_CONNECTOR_INSTANCE_ID}:[0-9a-f]{64}$`)),
        expect.not.stringContaining(MOCK_ACCESS_TOKEN),
        'EX',
        2400, // expires_in - 20 min: a run keeps the token for up to 15 (svc-041-02)
      );
    });

    it('uses no token of other credentials (svc-032-05, svc-041-01)', async () => {
      const cache = new Map<string, string>();
      mockRedis.get.mockImplementation((key: string) => Promise.resolve(cache.get(key) ?? null));
      mockRedis.set.mockImplementation((key: string, value: string) => Promise.resolve(cache.set(key, value) && 'OK'));
      let n = 0;
      fetchSpy.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ access_token: `token-${++n}`, expires_in: 3600 }))));
      const first = ['id', 'secret', 'refresh', 'com'] as const;
      const tokenOf = async ([id, secret, refresh, dc]: readonly [string, string, string, string]) => (await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, id, secret, refresh, dc)).accessToken;

      expect([await tokenOf(first), await tokenOf(first)]).toEqual(['token-1', 'token-1']);
      expect(await tokenOf(['id2', 'secret', 'refresh', 'com'])).toBe('token-2');
      expect(await tokenOf(['id', 'secret2', 'refresh', 'com'])).toBe('token-3');
      expect(await tokenOf(['id', 'secret', 'refresh2', 'com'])).toBe('token-4');
      expect(await tokenOf(['id', 'secret', 'refresh', 'eu'])).toBe('token-5');
      expect(await tokenOf(first)).toBe('token-1');
      expect(JSON.stringify([...cache])).not.toMatch(/secret|refresh|token-/);
    });

    it('does not keep a token that lives too short for a run', async () => {
      fetchSpy.mockResolvedValue(new Response(JSON.stringify({ access_token: MOCK_ACCESS_TOKEN, expires_in: 1200 })));
      await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('returns the cached token without calling fetch', async () => {
      const mint = () => service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: MOCK_ACCESS_TOKEN, api_domain: MOCK_API_DOMAIN, expires_in: 3600 })));
      await mint();
      mockRedis.get.mockResolvedValueOnce((mockRedis.set.mock.calls[0] as string[])[1]);
      mockRedis.set.mockClear();
      fetchSpy.mockClear();

      const result = await mint();

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      expect(result.apiDomain).toBe(MOCK_API_DOMAIN);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('falls through to mint when what is cached cannot be read', async () => {
      mockRedis.get.mockResolvedValueOnce(JSON.stringify({ apiDomain: MOCK_API_DOMAIN }));
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN, expires_in: 3600 }),
      });

      const result = await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('falls through to mint when Redis.get throws (non-fatal cache error)', async () => {
      mockRedis.get.mockRejectedValueOnce(new Error('Redis connection refused'));
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN, expires_in: 3600 }),
      });

      const result = await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('mintAndCache — auth errors', () => {
    it('throws BadRequestException on unknown dataCenter (no fetch)', async () => {
      await expect(service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'us')).rejects.toThrow(BadRequestException);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when Zoho returns { error: "invalid_code" }', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ error: 'invalid_code' }),
      });

      await expect(service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com')).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when Zoho returns HTTP 400 with invalid_client', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'invalid_client' }),
      });

      await expect(service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com')).rejects.toThrow(BadRequestException);
    });

    it('throws ServiceUnavailableException on network failure without leaking secrets', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND accounts.zoho.com'));

      let caughtErr: Error | undefined;
      try {
        await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');
      } catch (err) {
        caughtErr = err as Error;
      }

      expect(caughtErr).toBeInstanceOf(ServiceUnavailableException);
      const msg = (caughtErr as ServiceUnavailableException).message;
      expect(msg).not.toContain(MOCK_CLIENT_SECRET);
      expect(msg).not.toContain(MOCK_REFRESH_TOKEN);
    });

    it('secrets never appear in the thrown error message on auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'invalid_client', error_description: 'Client authentication failed' }),
      });

      let caughtErr: Error | undefined;
      try {
        await service.mintAndCache(MOCK_CONNECTOR_INSTANCE_ID, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, MOCK_REFRESH_TOKEN, 'com');
      } catch (err) {
        caughtErr = err as Error;
      }

      expect(caughtErr).toBeInstanceOf(BadRequestException);
      const msg = (caughtErr as BadRequestException).message;
      expect(msg).not.toContain(MOCK_CLIENT_SECRET);
      expect(msg).not.toContain(MOCK_REFRESH_TOKEN);
    });
  });
});
