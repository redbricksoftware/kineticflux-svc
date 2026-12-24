import { Test, TestingModule } from '@nestjs/testing';
import { CoupaTokenService } from './coupaToken.service.js';
import { TransientMintError } from '../internal/mintErrorClassifier.js';

const MOCK_INSTANCE_NAME = 'acme';
const MOCK_CLIENT_ID = 'testclientid12345678';
const MOCK_CLIENT_SECRET = 'testsecretvalue12345678';
const MOCK_ACCESS_TOKEN = 'mock_coupa_access_token_abc123';

// Minimal fetch response: the service only reads ok/status/json.
type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubResponse(r: FetchStubResponse): Response {
  return r as unknown as Response;
}

describe('CoupaTokenService', () => {
  let service: CoupaTokenService;
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CoupaTokenService],
    }).compile();

    service = module.get<CoupaTokenService>(CoupaTokenService);

    // Mock global fetch
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it.each([
      [undefined, 'core.purchase_order.read core.supplier.read core.invoice.read core.user.read'],
      [' \n ', 'core.purchase_order.read core.supplier.read core.invoice.read core.user.read'],
      ['core.invoice.read,core.invoice.write\n core.expense.read ', 'core.invoice.read core.invoice.write core.expense.read'],
      ['a&grant_type=password', 'a&grant_type=password'],
    ])('asks for the scopes of the connection: %j (runner-056-07)', async (scopes, scope) => {
      fetchSpy.mockResolvedValueOnce(Response.json({ access_token: MOCK_ACCESS_TOKEN }));
      await service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, scopes);
      expect([...new URLSearchParams(fetchSpy.mock.calls[0][1]?.body as string)]).toEqual([
        ['grant_type', 'client_credentials'],
        ['scope', scope],
      ]);
    });

    it('returns access token on success (happy path)', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: MOCK_ACCESS_TOKEN,
              token_type: 'Bearer',
              expires_in: 3600,
            }),
        }),
      );

      const result = await service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the per-tenant token URL was called with a POST + form headers.
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe(`https://${MOCK_INSTANCE_NAME}.coupahost.com/oauth2/token`);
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

      await expect(service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws when instanceName fails SSRF regex (invalid subdomain)', async () => {
      await expect(service.mintToken('-bad-start', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid coupa instance name/i);

      // No fetch should have been called (SSRF guard fires before HTTP)
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws on 404 (instance not found)', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 404,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/HTTP 404/);
    });

    it('throws on 5xx with instance-not-reachable message', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 503,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/cannot reach coupa/i);
    });

    it('SVC-QUAL-004: throws TransientMintError on 5xx so isTransientMintError classifies it correctly regardless of message wording', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 503,
          json: () => Promise.resolve({}),
        }),
      );

      await expect(service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toBeInstanceOf(TransientMintError);
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.mintToken(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('Unable to reach Coupa token endpoint');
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

      const result = await service.testCredentials(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with auth-failed reason on 401', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: 'invalid_client' }),
        }),
      );

      const result = await service.testCredentials(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/authentication failed/i);
        // Ensure client_secret is not leaked in the reason
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('returns ok: false with instance-name reason on SSRF-guard failure', async () => {
      const result = await service.testCredentials('-bad-', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/instance name must contain/i);
      }
    });

    it('returns ok: false with cannot-reach reason on network error', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND some-error'));

      const result = await service.testCredentials(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('returns ok: false without leaking clientSecret in any error path', async () => {
      fetchSpy.mockRejectedValueOnce(new Error(`credential: ${MOCK_CLIENT_SECRET}`));

      const result = await service.testCredentials(MOCK_INSTANCE_NAME, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });
  });
});
