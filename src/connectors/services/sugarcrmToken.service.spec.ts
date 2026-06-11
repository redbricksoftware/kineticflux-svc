import { jest as jestEsm } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import type { SugarcrmTokenService as SugarcrmTokenServiceType } from './sugarcrmToken.service.js';

// ── ESM mock setup ────────────────────────────────────────────────────────────
// Mock assertPublicUrlAsync from shared-dto/network so we can assert the SSRF
// guard fires BEFORE any network egress (sec C2 — SugarCRM instanceUrl is fully
// user-supplied). Default resolves (public host); individual tests override.
const assertPublicUrlAsync = jest.fn<Promise<void>, [url: string, field: string]>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync,
  assertPublicUrlSync: jest.fn(),
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  signWebhookBody: jest.fn().mockReturnValue('sha256=mock'),
  verifyWebhookSignature: jest.fn().mockReturnValue(true),
  parseWebhookTimestamp: jest.fn().mockReturnValue(Date.now()),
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
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    service = new SugarcrmTokenService();
    fetchSpy = jest.spyOn(global, 'fetch');
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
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
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${MOCK_INSTANCE_URL}/rest/v11/oauth2/token`);
      // Verify password is in body, not URL
      expect(url).not.toContain(MOCK_PASSWORD);
      const bodyParsed = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(bodyParsed.grant_type).toBe('password');
      expect(bodyParsed.platform).toBe('base');
      expect(bodyParsed.client_id).toBe(MOCK_CLIENT_ID);
    });

    it('SSRF-guards the user-supplied instanceUrl before any network egress', async () => {
      // assertPublicUrlAsync rejects a private/loopback host — the guard must
      // fire BEFORE fetch is ever called.
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('host 169.254.169.254 is not allowed'));

      await expect(service.mintToken('http://169.254.169.254/', MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow('host 169.254.169.254 is not allowed');

      expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254/rest/v11/oauth2/token', 'instanceUrl');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('passes the assembled token URL (public host) through the SSRF guard, then fetches', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { access_token: MOCK_ACCESS_TOKEN }));

      await service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET);

      expect(assertPublicUrlAsync).toHaveBeenCalledWith(`${MOCK_INSTANCE_URL}/rest/v11/oauth2/token`, 'instanceUrl');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException on 401', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(401, { error: 'invalid_grant', error_description: 'Authentication failure' }));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on 400 invalid_grant', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(400, { error: 'invalid_grant', error_description: 'Invalid credentials' }));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException on network error', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ENOTFOUND acme.sugarondemand.com'));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('throws when access_token is missing from response', async () => {
      fetchSpy.mockResolvedValueOnce(fetchJson(200, { token_type: 'bearer' })); // no access_token

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);
    });

    it('uses redirect:manual so a 3xx redirect to an internal host is never followed (svc-14-F2)', async () => {
      // A 302 redirect to an internal target (e.g. 169.254.169.254) must be
      // treated as a failure, not silently followed — assertPublicUrlAsync guards
      // the original URL but cannot cover redirect targets (TOCTOU + redirect-follow
      // bypass). With redirect:'manual' fetch returns the 3xx directly and never
      // connects to the redirect location.
      fetchSpy.mockResolvedValueOnce(fetchJson(302, {}));

      await expect(service.mintToken(MOCK_INSTANCE_URL, MOCK_USERNAME, MOCK_PASSWORD, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET)).rejects.toThrow(BadRequestException);

      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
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
