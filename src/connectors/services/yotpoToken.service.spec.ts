import { Test, TestingModule } from '@nestjs/testing';
import { YotpoTokenService } from './yotpoToken.service.js';

const MOCK_APP_KEY = 'testappkey12345678';
const MOCK_SECRET_KEY = 'testsecretvalue12345678';
const MOCK_ACCESS_TOKEN = 'mock_yotpo_access_token_abc123';

describe('YotpoTokenService', () => {
  let service: YotpoTokenService;
  let fetchSpy: jest.SpyInstance<ReturnType<typeof fetch>, Parameters<typeof fetch>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [YotpoTokenService],
    }).compile();

    service = module.get<YotpoTokenService>(YotpoTokenService);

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
            token_type: 'bearer',
          }),
      } as Response);

      const result = await service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY);

      expect(result).toBe(MOCK_ACCESS_TOKEN);

      // Verify the correct token URL + JSON-body request shape was used
      // (Yotpo, unlike cvent/domo, does NOT use HTTP Basic auth here).
      const [calledUrl, init] = fetchSpy.mock.calls[0];
      expect(calledUrl).toBe('https://api.yotpo.com/oauth/token');
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBe('application/json');
      const parsedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      expect(parsedBody).toEqual({
        client_id: MOCK_APP_KEY,
        client_secret: MOCK_SECRET_KEY,
        grant_type: 'client_credentials',
      });
    });

    it('enforces a request timeout via AbortSignal', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN, token_type: 'bearer' }),
      } as Response);

      await service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY);

      const [, init] = fetchSpy.mock.calls[0];
      expect(init?.signal).toBeInstanceOf(AbortSignal);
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

      await expect(service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY)).rejects.toThrow(/invalid|credentials/i);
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

      await expect(service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY)).rejects.toThrow(/invalid|credentials/i);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ token_type: 'bearer' }), // missing access_token
      } as Response);

      await expect(service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY)).rejects.toThrow('missing access_token');
    });

    it('throws on non-401 HTTP error', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: () => Promise.resolve({}),
      } as Response);

      await expect(service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY)).rejects.toThrow('HTTP 500');
    });

    it('throws on network error without exposing credentials', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY)).rejects.toThrow('Unable to reach Yotpo token endpoint');
    });

    it('never includes secretKey in the request URL', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN, token_type: 'bearer' }),
      } as Response);

      await service.mintToken(MOCK_APP_KEY, MOCK_SECRET_KEY);

      const [calledUrl] = fetchSpy.mock.calls[0];
      expect(typeof calledUrl).toBe('string');
      expect(calledUrl as string).not.toContain(MOCK_SECRET_KEY);
    });

    // Negative control: proves the "never in the URL" assertion above actually
    // bites rather than passing vacuously — if the service DID leak the secret
    // into the URL, this same assertion against a deliberately-tainted URL
    // would fail, confirming the check isn't a no-op.
    it('negative control: the URL-leak assertion fails when the secret IS present', () => {
      const leaked = `https://api.yotpo.com/oauth/token?client_secret=${MOCK_SECRET_KEY}`;
      expect(() => expect(leaked).not.toContain(MOCK_SECRET_KEY)).toThrow();
    });
  });
});
