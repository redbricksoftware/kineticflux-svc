import { Test, TestingModule } from '@nestjs/testing';
import { CventTokenService } from './cventToken.service.js';

const MOCK_CLIENT_ID = 'testclientid12345678';
const MOCK_CLIENT_SECRET = 'testsecretvalue12345678';
const MOCK_ACCESS_TOKEN = 'mock_cvent_access_token_abc123';

describe('CventTokenService', () => {
  let service: CventTokenService;
  let fetchSpy: jest.SpyInstance<ReturnType<typeof fetch>, Parameters<typeof fetch>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CventTokenService],
    }).compile();

    service = module.get<CventTokenService>(CventTokenService);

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
        json: () =>
          Promise.resolve({
            access_token: MOCK_ACCESS_TOKEN,
            token_type: 'Bearer',
            expires_in: 3600,
          }),
      } as Response);

      const result = await service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the correct token URL + request shape was used.
      const [calledUrl, init] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe('https://api-platform.cvent.com/ea/oauth2/token');
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');

      // runner-190-01: without a scope the token gets all scopes of the application.
      expect(Object.fromEntries(new URLSearchParams(init?.body as string | URLSearchParams))).toEqual({ grant_type: 'client_credentials', client_id: MOCK_CLIENT_ID });

      // Verify client_secret is NOT in the URL (it's in the Authorization header)
      expect(typeof calledUrl).toBe('string');
      expect(calledUrl as string).not.toContain(MOCK_CLIENT_SECRET);
    });

    it('asks the server of the region, and no other (runner-190-02)', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(Response.json({ access_token: MOCK_ACCESS_TOKEN })));
      await service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, 'na');
      await service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, 'eu');
      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, 'evil.example')).rejects.toThrow('must be "na" or "eu"');
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(['https://api-platform.cvent.com/ea/oauth2/token', 'https://api-platform-eur.cvent.com/ea/oauth2/token']);
    });

    it('throws a user-friendly error on 401 auth failure', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () =>
          Promise.resolve({
            error: 'invalid_client',
            error_description: 'Invalid client credentials',
          }),
      } as Response);

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws a user-friendly error on 400 invalid_grant', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () =>
          Promise.resolve({
            error: 'invalid_grant',
            error_description: 'Invalid grant',
          }),
      } as Response);

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ token_type: 'Bearer' }), // missing access_token
      } as Response);

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('missing access_token');
    });

    it('throws on non-401 HTTP error', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: () => Promise.resolve({}),
      } as Response);

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('HTTP 500');
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.mintToken(MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('Unable to reach Cvent token endpoint');
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true on successful token mint', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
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
        json: () => Promise.resolve({ error: 'invalid_client' }),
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

    it('fully redacts a secret appearing multiple times in the failure reason', async () => {
      const repeated = 'sec-REPEAT-cv';
      // A non-auth (500) error whose body echoes the secret twice — the reason
      // falls through to the raw safeMsg branch, proving multi-occurrence redaction.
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
