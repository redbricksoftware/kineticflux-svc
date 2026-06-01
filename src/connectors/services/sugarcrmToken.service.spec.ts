import { SugarcrmTokenService } from './sugarcrmToken.service.js';
import { BadRequestException } from '@nestjs/common';

const MOCK_INSTANCE_URL = 'https://acme.sugarondemand.com';
const MOCK_USERNAME = 'admin';
const MOCK_PASSWORD = 'super-secret-password-123';
const MOCK_CLIENT_ID = 'sugar';
const MOCK_CLIENT_SECRET = '';
const MOCK_ACCESS_TOKEN = 'mock_sugar_access_token_abc123';

describe('SugarcrmTokenService', () => {
  let service: SugarcrmTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    service = new SugarcrmTokenService();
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
          token_type: 'bearer',
          expires_in: 3600,
        }),
      } as unknown as Response);

      const token = await service.mintToken(
        MOCK_INSTANCE_URL,
        MOCK_USERNAME,
        MOCK_PASSWORD,
        MOCK_CLIENT_ID,
        MOCK_CLIENT_SECRET,
      );

      expect(token).toBe(MOCK_ACCESS_TOKEN);
      // Verify the request goes to the right URL
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${MOCK_INSTANCE_URL}/rest/v11/oauth2/token`);
      // Verify password is in body, not URL
      expect(url).not.toContain(MOCK_PASSWORD);
      const bodyParsed = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(bodyParsed.grant_type).toBe('password');
      expect(bodyParsed.platform).toBe('base');
      expect(bodyParsed.client_id).toBe(MOCK_CLIENT_ID);
    });

    it('throws BadRequestException on 401', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_grant', error_description: 'Authentication failure' }),
      } as unknown as Response);

      await expect(
        service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on 400 invalid_grant', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'Invalid credentials' }),
      } as unknown as Response);

      await expect(
        service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on network error', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND acme.sugarondemand.com'));

      await expect(
        service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ token_type: 'bearer' }), // no access_token
      } as unknown as Response);

      await expect(
        service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true when mint succeeds', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: MOCK_ACCESS_TOKEN, token_type: 'bearer', expires_in: 3600 }),
      } as unknown as Response);

      const result = await service.testCredentials(
        MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET,
      );

      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false when credentials are invalid', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_grant', error_description: 'Authentication failure' }),
      } as unknown as Response);

      const result = await service.testCredentials(
        MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/authentication failed/i);
        expect(result.reason).not.toContain(MOCK_PASSWORD);
      }
    });
  });
});
