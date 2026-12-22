import { Test, TestingModule } from '@nestjs/testing';
import { SfmcTokenService } from './sfmcToken.service.js';

const MOCK_SUBDOMAIN = 'mc0123456789';
const MOCK_CLIENT_ID = 'testclientid';
const MOCK_CLIENT_SECRET = 'testclientsecret';
const MOCK_ACCESS_TOKEN = 'mock_access_token_abc123';
const MOCK_REST_INSTANCE_URL = 'https://mc0123456789.rest.marketingcloudapis.com';

// Minimal fetch response: the service only reads ok/status/json.
type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubResponse(r: FetchStubResponse): Response {
  return r as unknown as Response;
}

describe('SfmcTokenService', () => {
  let service: SfmcTokenService;
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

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
      // Salesforce's documented example (shared-dto-005-01).
      expect(SfmcTokenService.isValidSubdomain('mc563885gzs27c5t9-63k636ttgm')).toBe(true);
    });

    it('rejects invalid subdomains', () => {
      expect(SfmcTokenService.isValidSubdomain('notmc')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mc-leading-hyphen')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mctrailing-')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mc123.evil.com')).toBe(false);
      expect(SfmcTokenService.isValidSubdomain('mc')).toBe(false); // just "mc" with no alphanumeric suffix
    });
  });

  describe('mintToken', () => {
    it('returns accessToken and restInstanceUrl on success', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: MOCK_ACCESS_TOKEN,
              token_type: 'Bearer',
              expires_in: 1200,
              rest_instance_url: MOCK_REST_INSTANCE_URL + '/',
            }),
        }),
      );

      const result = await service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      // Trailing slash should be stripped
      expect(result.restInstanceUrl).toBe(MOCK_REST_INSTANCE_URL);

      // Verify the correct token URL was called with a POST + JSON headers.
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe(`https://${MOCK_SUBDOMAIN}.auth.marketingcloudapis.com/v2/token`);
      expect(calledInit?.method).toBe('POST');
      const headers = calledInit?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBe('application/json');

      // Verify client_secret is NOT in the URL (it's in the JSON body)
      expect(typeof calledUrl).toBe('string');
      expect(calledUrl as string).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('throws on 401 auth failure', async () => {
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

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('401');
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ token_type: 'Bearer' }), // missing access_token
        }),
      );

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('missing access_token');
    });

    it('throws when rest_instance_url is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN }), // missing rest_instance_url
        }),
      );

      await expect(service.mintToken(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('missing rest_instance_url');
    });

    it('throws on invalid subdomain without making HTTP call', async () => {
      await expect(service.mintToken('invalid-subdomain', MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('not valid');

      expect(fetchSpy).not.toHaveBeenCalled();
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
              rest_instance_url: MOCK_REST_INSTANCE_URL,
            }),
        }),
      );

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false with user-friendly reason on auth failure', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: 'invalid_client' }),
        }),
      );

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('Authentication failed');
        // Ensure client_secret is not leaked in the reason
        expect(result.reason).not.toContain(MOCK_CLIENT_SECRET);
      }
    });

    it('fully redacts a secret appearing multiple times in the failure reason', async () => {
      const repeated = 'sec-REPEAT-sfmc';
      fetchSpy.mockRejectedValueOnce(new Error(`boom ${repeated} mid ${repeated} end`));

      const result = await service.testCredentials(MOCK_SUBDOMAIN, MOCK_CLIENT_ID, repeated);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(repeated);
        expect(result.reason.match(/\[REDACTED\]/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
      }
    });
  });
});
