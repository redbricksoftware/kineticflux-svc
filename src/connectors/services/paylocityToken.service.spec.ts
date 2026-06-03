import { Test, TestingModule } from '@nestjs/testing';
import { PaylocityTokenService } from './paylocityToken.service.js';

const MOCK_CLIENT_ID = 'testclientid';
const MOCK_CLIENT_SECRET = 'testclientsecret';
const MOCK_ACCESS_TOKEN = 'mock_access_token_abc123';

// Minimal fetch response: the service only reads ok/status/json.
type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubResponse(r: FetchStubResponse): Response {
  return r as unknown as Response;
}

describe('PaylocityTokenService', () => {
  let service: PaylocityTokenService;
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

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
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: MOCK_ACCESS_TOKEN,
              token_type: 'Bearer',
              expires_in: 3600,
              scope: 'WebLinkAPI',
            }),
        }),
      );

      const result = await service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the correct token URL was called with a POST + form headers.
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe('https://api.paylocity.com/IdentityServer/connect/token');
      expect(calledInit?.method).toBe('POST');
      const headers = calledInit?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');

      // Verify client_secret is NOT in the URL (it's in the Authorization header)
      expect(typeof calledUrl).toBe('string');
      expect(calledUrl as string).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('throws a user-friendly error on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () =>
            Promise.resolve({
              error: 'invalid_client',
              error_description: 'Invalid client credentials',
            }),
        }),
      );

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ token_type: 'Bearer' }), // missing access_token
        }),
      );

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('missing access_token');
    });

    it('throws on non-401 HTTP error', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 500,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('HTTP 500');
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('Unable to reach Paylocity token endpoint');
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true on successful token mint', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: MOCK_ACCESS_TOKEN,
              token_type: 'Bearer',
            }),
        }),
      );

      const result = await service.testCredentials(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with user-friendly reason on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: 'invalid_client' }),
        }),
      );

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

    it('fully redacts a secret appearing multiple times in the failure reason', async () => {
      const repeated = 'sec-REPEAT-pay';
      fetchSpy.mockRejectedValueOnce(new Error(`boom ${repeated} mid ${repeated} end`));

      const result = await service.testCredentials(MOCK_CLIENT_ID, repeated);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(repeated);
        expect(result.reason.match(/\[REDACTED\]/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
      }
    });
  });
});
