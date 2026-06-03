import { MarketoTokenService } from './marketoToken.service.js';

function fetchJson(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

const MUNCHKIN = '123-ABC-456';
const CLIENT_ID = 'mkto-client-id';
const CLIENT_SECRET = 'mkto-super-secret-xyz';
const ACCESS_TOKEN = 'mkto_access_token_abc';

describe('MarketoTokenService', () => {
  let service: MarketoTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    service = new MarketoTokenService();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('returns the access token on success', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { access_token: ACCESS_TOKEN, token_type: 'bearer', expires_in: 3599 }));

      const token = await service.mintToken(MUNCHKIN, CLIENT_ID, CLIENT_SECRET);
      expect(token).toBe(ACCESS_TOKEN);
    });

    it('does NOT place the client_secret in the request URL/query string', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { access_token: ACCESS_TOKEN }));

      await service.mintToken(MUNCHKIN, CLIENT_ID, CLIENT_SECRET);

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
      // The secret must not leak into the URL (proxies / access logs capture URLs).
      expect(url).not.toContain(CLIENT_SECRET);
      expect(url).not.toContain('client_secret');
      // It belongs in the POST form body instead. The service sends a string body
      // (URLSearchParams.toString()), so narrow to string before asserting.
      expect(init?.method).toBe('POST');
      expect(typeof init?.body).toBe('string');
      const body = typeof init?.body === 'string' ? init.body : '';
      expect(body).toContain('grant_type=client_credentials');
      expect(body).toContain(`client_id=${CLIENT_ID}`);
      expect(body).toContain(`client_secret=${CLIENT_SECRET}`);
    });

    it('rejects an invalid munchkinId without firing a request', async () => {
      await expect(service.mintToken('not-valid', CLIENT_ID, CLIENT_SECRET)).rejects.toThrow(/munchkinId/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws on non-OK response', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(401, { error: 'unauthorized', error_description: 'bad creds' }));
      await expect(service.mintToken(MUNCHKIN, CLIENT_ID, CLIENT_SECRET)).rejects.toThrow(/HTTP 401/);
    });

    it('throws when access_token is missing', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { token_type: 'bearer' }));
      await expect(service.mintToken(MUNCHKIN, CLIENT_ID, CLIENT_SECRET)).rejects.toThrow(/missing access_token/);
    });
  });

  describe('testCredentials redaction', () => {
    it('fully redacts a secret appearing multiple times in the failure reason', async () => {
      const repeated = 'sec-REPEAT-1';
      // Mint fails with a message echoing the secret twice — the safeMsg branch
      // must redact EVERY occurrence (split/join, not replace).
      fetchSpy.mockResolvedValueOnce(fetchJson(400, { error: `bad ${repeated} and ${repeated} again`, error_description: '' }));

      const result = await service.testCredentials(MUNCHKIN, CLIENT_ID, repeated);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain(repeated);
        expect(result.reason.match(/\[REDACTED\]/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
      }
    });
  });
});
