import { Test, TestingModule } from '@nestjs/testing';
import { PaylocityTokenService } from './paylocityToken.service.js';

const MOCK_CLIENT_ID = 'testclientid';
const MOCK_CLIENT_SECRET = 'testclientsecret';
const MOCK_ACCESS_TOKEN = 'mock_access_token_abc123';

describe('PaylocityTokenService', () => {
  let service: PaylocityTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PaylocityTokenService],
    }).compile();

    service = module.get<PaylocityTokenService>(PaylocityTokenService);

    // Mock global fetch
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('returns access token on success', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: MOCK_ACCESS_TOKEN,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'WebLinkAPI',
        }),
      } as Response);

      const result = await service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the correct token URL was called
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.paylocity.com/IdentityServer/connect/token',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/x-www-form-urlencoded',
          }),
        }),
      );

      // Verify client_secret is NOT in the URL (it's in the Authorization header)
      const [calledUrl] = fetchSpy.mock.calls[0] as [string, ...unknown[]];
      expect(calledUrl).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('throws a user-friendly error on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({
          error: 'invalid_client',
          error_description: 'Invalid client credentials',
        }),
      } as Response);

      await expect(
        service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ token_type: 'Bearer' }), // missing access_token
      } as Response);

      await expect(
        service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('missing access_token');
    });

    it('throws on non-401 HTTP error', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      } as Response);

      await expect(
        service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('HTTP 500');
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(
        service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow('Unable to reach Paylocity token endpoint');
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true on successful token mint', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: MOCK_ACCESS_TOKEN,
          token_type: 'Bearer',
        }),
      } as Response);

      const result = await service.testCredentials(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with user-friendly reason on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_client' }),
      } as Response);

      const result = await service.testCredentials(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/authentication failed|invalid|credentials/i);
        // Ensure client_secret is not leaked in the reason
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('returns ok: false on network error without leaking client_secret', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND'));

      const result = await service.testCredentials(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });
  });
});
