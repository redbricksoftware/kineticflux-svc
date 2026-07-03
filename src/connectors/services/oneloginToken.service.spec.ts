import { Test, TestingModule } from '@nestjs/testing';
import { OneloginTokenService } from './oneloginToken.service.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';

const MOCK_SUBDOMAIN = 'acme';
const MOCK_CLIENT_ID = 'testclientid12345678';
const MOCK_CLIENT_SECRET = 'testsecretvalue12345678';
const MOCK_ACCESS_TOKEN = 'mock_onelogin_access_token_abc123';

// Minimal fetch response: the service only reads ok/status/json.
type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubResponse(r: FetchStubResponse): Response {
  return r as unknown as Response;
}

describe('OneloginTokenService', () => {
  let service: OneloginTokenService;
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [OneloginTokenService],
    }).compile();

    service = module.get<OneloginTokenService>(OneloginTokenService);

    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('returns access token on success (happy path)', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: MOCK_ACCESS_TOKEN,
              token_type: 'bearer',
              expires_in: 36000,
            }),
        }),
      );

      const result = await service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the per-tenant token URL was called with a POST + JSON headers.
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe(`https://${MOCK_SUBDOMAIN}.onelogin.com/auth/oauth2/v2/token`);
      expect(calledInit?.method).toBe('POST');
      const headers = calledInit?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBe('application/json');

      // Verify client_secret is NOT in the URL (it's in the Authorization header)
      expect(typeof calledUrl).toBe('string');
      expect(calledUrl as string).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('uses HTTP Basic auth (Authorization: Basic base64(clientId:clientSecret))', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN }),
        }),
      );

      await service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      const [, calledInit] = fetchSpy.mock.calls[0];
      const headers = calledInit?.headers as Record<string, string> | undefined;
      const expectedBasic = Buffer.from(`${MOCK_CLIENT_ID}:${MOCK_CLIENT_SECRET}`).toString('base64');
      expect(headers?.['Authorization']).toBe(`Basic ${expectedBasic}`);
    });

    it('throws a user-friendly error on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () =>
            Promise.resolve({
              name: 'UnauthorizedError',
              message: 'Unauthorized',
              statusCode: 401,
            }),
        }),
      );

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/credentials are invalid/i);
    });

    it('throws when subdomain fails SSRF regex (starts with hyphen)', async () => {
      await expect(service.mintToken('-bad-start', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid onelogin subdomain/i);

      // No fetch should have been called (SSRF guard fires before HTTP)
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws when subdomain fails SSRF regex (injection attempt)', async () => {
      await expect(service.mintToken('acme.evil.com/path?x=', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid onelogin subdomain/i);

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws on 5xx with cannot-reach-subdomain message', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 503,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/cannot reach onelogin/i);
    });

    it('SVC-QUAL-004: throws TransientMintError on 5xx so isTransientMintError classifies it correctly regardless of message wording', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 503,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toBeInstanceOf(TransientMintError);
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('Unable to reach OneLogin token endpoint');
    });

    it('does not include clientSecret in network error messages surfaced by testCredentials', async () => {
      // mintToken propagates the raw network error message;
      // testCredentials is responsible for redacting clientSecret before returning it to callers.
      // This test verifies that testCredentials correctly strips the secret even if
      // the underlying network error happens to mention it.
      fetchSpy.mockRejectedValueOnce(new Error(`secret=${MOCK_CLIENT_SECRET}`));

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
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
              token_type: 'bearer',
            }),
        }),
      );

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with auth-failed reason on 401', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ name: 'UnauthorizedError', message: 'Unauthorized' }),
        }),
      );

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/authentication failed/i);
        // Ensure client_secret is not leaked in the reason
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('returns ok: false with subdomain reason on SSRF-guard failure', async () => {
      const result = await service.testCredentials('-bad-', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/subdomain must contain/i);
      }
    });

    it('returns ok: false with cannot-reach reason on network error', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND some-error'));

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('returns ok: false without leaking clientSecret in any error path', async () => {
      fetchSpy.mockRejectedValueOnce(new Error(`credential: ${MOCK_CLIENT_SECRET}`));

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });
  });
});
