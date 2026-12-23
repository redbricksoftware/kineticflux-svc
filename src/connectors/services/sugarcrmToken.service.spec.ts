import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { SugarcrmTokenService as SugarcrmTokenServiceType } from './sugarcrmToken.service.js';

// Answers instead of the network. That fetchPinned refuses private addresses and is
// used as it should be is in pinnedTokenServices.spec.ts, with the real one.
const real = await import('../../shared/network/fetchPinned.js');
const fetchSpy = jest.fn<Promise<Response>, [url: string, init: RequestInit]>();
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  ...real,
  fetchPinned: async (url: string, init: RequestInit, consume: (r: Response) => Promise<unknown>) => consume(await fetchSpy(url, init)),
}));

const { SugarcrmTokenService } = await import('./sugarcrmToken.service.js');

/**
 * Build a minimal fetch Response stub carrying only the fields the service reads
 * (ok/status/json). The partial→Response cast lives here once (it is genuinely
 * narrowing, so it is NOT an unnecessary assertion); call sites stay cast-free,
 * and `json` returns an already-resolved promise so there is no needless `async`.
 */
function fetchJson(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

const MOCK_INSTANCE_URL = 'https://acme.sugarondemand.com';
const MOCK_USERNAME = 'admin';
const MOCK_PASSWORD = 'super-secret-password-123';
const MOCK_CLIENT_ID = 'sugar';
const MOCK_CLIENT_SECRET = '';
const MOCK_ACCESS_TOKEN = 'mock_sugar_access_token_abc123';

describe('SugarcrmTokenService', () => {
  let service: InstanceType<typeof SugarcrmTokenServiceType>;

  beforeEach(() => {
    service = new SugarcrmTokenService();
    fetchSpy.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('returns access token on success', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { access_token: MOCK_ACCESS_TOKEN, token_type: 'bearer', expires_in: 3600 }));

      const token = await service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(token).toBe(MOCK_ACCESS_TOKEN);
      // Verify the request goes to the right URL
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe(`${MOCK_INSTANCE_URL}/rest/v11/oauth2/token`);
      // Verify password is in body, not URL
      expect(url).not.toContain(MOCK_PASSWORD);
      const bodyParsed = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(bodyParsed.grant_type).toBe('password');
      expect(bodyParsed.platform).toBe('base');
      expect(bodyParsed.client_id).toBe(MOCK_CLIENT_ID);
    });

    it.each([
      [400, { error: 'invalid_grant', error_message: 'An invalid platform was specified' }],
      [401, { error: 'invalid_platform' }],
    ])('names the setting when Sugar refuses the platform with %s (runner-131-02)', async (status, body) => {
      fetchSpy.mockResolvedValueOnce(fetchJson(status, body));
      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, '', 'kineticflux')).rejects.toThrow('does not accept the Platform "kineticflux" of this connection');
      expect(JSON.parse(fetchSpy.mock.calls[0][1].body as string)).toMatchObject({ platform: 'kineticflux' });
    });

    it('says that the address is not allowed when the SSRF guard refuses it', async () => {
      fetchSpy.mockRejectedValueOnce(new real.SsrfPolicyError('host 169.254.169.254 is not allowed'));
      await expect(service.mintToken('http://169.254.169.254/', MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('host 169.254.169.254 is not allowed');
    });

    it('throws BadRequestException on 401', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(401, { error: 'invalid_grant', error_description: 'Authentication failure' }));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on 400 invalid_grant', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(400, { error: 'invalid_grant', error_description: 'Invalid credentials' }));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('throws ServiceUnavailableException on network error, so that the run is tried again', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND acme.sugarondemand.com'));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(ServiceUnavailableException);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { token_type: 'bearer' })); // no access_token

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('uses redirect:manual so a 3xx redirect to an internal host is never followed (svc-14-F2)', async () => {
      // A 302 redirect to an internal target (e.g. 169.254.169.254) must be
      // treated as a failure, not silently followed — the guard covers the
      // original URL and not where it redirects to. With redirect:'manual' fetch returns the 3xx directly and never
      // connects to the redirect location.
      fetchSpy.mockResolvedValueOnce(fetchJson(302, {}));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);

      const [, init] = fetchSpy.mock.calls[0];
      expect((init as { redirect?: string }).redirect).toBe('manual');
    });
  });

  describe('testCredentials', () => {
    it('returns ok: true when mint succeeds', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { access_token: MOCK_ACCESS_TOKEN, token_type: 'bearer', expires_in: 3600 }));

      const result = await service.testCredentials(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result).toEqual({ ok: true });
    });

    it('returns ok: false when credentials are invalid', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(401, { error: 'invalid_grant', error_description: 'Authentication failure' }));

      const result = await service.testCredentials(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toMatch(/authentication failed/i);
        expect(result.reason).not.toContain(MOCK_PASSWORD);
      }
    });

    it('XC-secrets-F2: vendor error_message is NOT included in the user-facing reason', async () => {
      const sensitiveVendorText = 'pw-REPEAT-xyz is invalid for tenant sugarcrm-xyz.example.com';
      // The vendor echoes sensitive text in error_message — after our fix this
      // must never reach the user-facing reason string.
      fetchSpy.mockResolvedValueOnce(fetchJson(500, { error_message: sensitiveVendorText }));

      const result = await service.testCredentials(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        // Vendor error_message must NOT appear in the reason.
        expect(result.reason).not.toContain(sensitiveVendorText);
        expect(result.reason).not.toContain('pw-REPEAT-xyz');
        // The reason should be a safe, actionable string.
        expect(result.reason).toMatch(/HTTP 500/i);
      }
    });
  });
});
