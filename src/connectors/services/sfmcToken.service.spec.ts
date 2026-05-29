import { Test, TestingModule } from '@nestjs/testing';
import { SfmcTokenService } from './sfmcToken.service.js';

const MOCK_SUBDOMAIN = 'mc0123456789';
const MOCK_CLIENT_ID = 'testclientid';
const MOCK_CLIENT_SECRET = 'testclientsecret';
const MOCK_ACCESS_TOKEN = 'mock_access_token_abc123';
const MOCK_REST_INSTANCE_URL = 'https://mc0123456789.rest.marketingcloudapis.com';

describe('SfmcTokenService', () => {
  let service: SfmcTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [SfmcTokenService],
    }).compile();

    service = module.get<SfmcTokenService>(SfmcTokenService);

    // Mock global fetch
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('isValidSubdomain (static)', () => {
    it('accepts valid TSSD subdomains', () => {
      expect(SfmcTokenService.isValidSubdomain('mc0123456789')).toBe(true);
      expect(SfmcTokenService.isValidSubdomain('mcabcdef123')).toBe(true);
      expect(SfmcTokenService.isValidSubdomain('mcXYZ987')).toBe(true);
    });

    it('rejects invalid subdomains', () => {
      expect(SfmcTokenService.isValidSubdomain('notmc')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mc-with-hyphens')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mc')).toBe(false); // just "mc" with no alphanumeric suffix
    });
  });

  describe('mintToken', () => {
    it('returns accessToken and restInstanceUrl on success', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: MOCK_ACCESS_TOKEN,
          token_type: 'Bearer',
          expires_in: 1200,
          rest_instance_url: MOCK_REST_INSTANCE_URL + '/',
        }),
      } as Response);

      const result = await service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      // Trailing slash should be stripped
      expect(result.restInstanceUrl).toBe(MOCK_REST_INSTANCE_URL);

      // Verify the correct token URL was called
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://${MOCK_SUBDOMAIN}.auth.marketingcloudapis.com/v2/token`,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        }),
      );

      // Verify client_secret is NOT in the URL (it's in the JSON body)
      const [calledUrl] = fetchSpy.mock.calls[0] as [string, ...unknown[]];
      expect(calledUrl).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('throws on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({
          error: 'invalid_client',
          error_description: 'Invalid client credentials',
        }),
      } as Response);

      await expect(
        service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('401');
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ token_type: 'Bearer' }), // missing access_token
      } as Response);

      await expect(
        service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('missing access_token');
    });

    it('throws when rest_instance_url is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: MOCK_ACCESS_TOKEN }), // missing rest_instance_url
      } as Response);

      await expect(
        service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('missing rest_instance_url');
    });

    it('throws on invalid subdomain without making HTTP call', async () => {
      await expect(
        service.mintToken('invalid-subdomain', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('not valid');

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true on successful token mint', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: MOCK_ACCESS_TOKEN,
          rest_instance_url: MOCK_REST_INSTANCE_URL,
        }),
      } as Response);

      const result = await service.testCredentials(
        MOCK_SUBDOMAIN,
        MOCK_CLIENT_ID,
        MOCK_CLIENT_SECRET,
      );
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with user-friendly reason on auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_client' }),
      } as Response);

      const result = await service.testCredentials(
        MOCK_SUBDOMAIN,
        MOCK_CLIENT_ID,
        MOCK_CLIENT_SECRET,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('Authentication failed');
        // Ensure client_secret is not leaked in the reason
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });
  });
});
