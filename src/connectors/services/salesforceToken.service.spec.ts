import { jest as jestEsm } from '@jest/globals';
import type { SalesforceTokenService as SalesforceTokenServiceType } from './salesforceToken.service.js';

// ── ESM mock: fetchPinned ─────────────────────────────────────────────────────
// Must be declared BEFORE the dynamic import of the SUT. The SUT dials a
// TENANT-SUPPLIED host, so the pinned fetch is the egress primitive under test —
// tests drive it directly (response shapes, SsrfPolicyError, transport throw)
// rather than spying on global fetch, which the SUT deliberately does not use.
const fetchPinnedMock: jest.MockedFunction<typeof import('../../shared/network/fetchPinned.js').fetchPinned> = jest.fn();
class MockSsrfPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  fetchPinned: fetchPinnedMock,
  SsrfPolicyError: MockSsrfPolicyError,
}));

const { SalesforceTokenService } = await import('./salesforceToken.service.js');
const { TransientMintError } = await import('../internal/mintErrorClassifier.js');
const { isTransientMintError } = await import('../internal/mintErrorClassifier.js');

const MY_DOMAIN_URL = 'https://acme.my.salesforce.com';
const CONSUMER_KEY = 'consumer-key-123';
const CONSUMER_SECRET = 'consumer-secret-456';
const ACCESS_TOKEN = 'sf-access-token-789';
const INSTANCE_URL = 'https://acme.my.salesforce.com';

/** Drive the SUT's `consume` callback with a synthetic Response. */
function respondWith(status: number, body: unknown): void {
  fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) => consume(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));
}

describe('SalesforceTokenService', () => {
  let service: SalesforceTokenServiceType;

  beforeEach(() => {
    fetchPinnedMock.mockReset();
    service = new SalesforceTokenService();
  });

  describe('mintToken — success', () => {
    it('returns accessToken + instanceUrl and posts the client_credentials form to /services/oauth2/token', async () => {
      respondWith(200, { access_token: ACCESS_TOKEN, instance_url: INSTANCE_URL, token_type: 'Bearer' });

      const result = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET);
      expect(result).toEqual({ accessToken: ACCESS_TOKEN, instanceUrl: INSTANCE_URL });

      const [url, init, , options] = fetchPinnedMock.mock.calls[0];
      expect(url).toBe('https://acme.my.salesforce.com/services/oauth2/token');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
      // The form body is where client_secret belongs — never the query string.
      expect(String(url)).not.toContain(CONSUMER_SECRET);
      const params = new URLSearchParams(init.body as string);
      expect(Object.fromEntries(params)).toEqual({ grant_type: 'client_credentials', client_id: CONSUMER_KEY, client_secret: CONSUMER_SECRET });
      // A 3xx must not replay the client_secret at a redirect target.
      expect(init.redirect).toBe('manual');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(options?.field).toBe('myDomainUrl');
    });

    it('trims a trailing slash off myDomainUrl and off the returned instance_url', async () => {
      respondWith(200, { access_token: ACCESS_TOKEN, instance_url: 'https://acme.my.salesforce.com/' });
      const result = await service.mintToken('https://acme.my.salesforce.com/', CONSUMER_KEY, CONSUMER_SECRET);
      expect(fetchPinnedMock.mock.calls[0][0]).toBe('https://acme.my.salesforce.com/services/oauth2/token');
      expect(result.instanceUrl).toBe('https://acme.my.salesforce.com');
    });
  });

  describe('myDomainUrl host allowlist — rejected BEFORE any egress', () => {
    it.each([
      ['plain http', 'http://acme.my.salesforce.com'],
      ['non-salesforce host', 'https://evil.example.com'],
      ['salesforce.com as a path, not a host', 'https://evil.example.com/salesforce.com'],
      ['suffix-smuggling host', 'https://evilsalesforce.com'],
      ['loopback', 'https://127.0.0.1'],
      ['cloud metadata', 'https://169.254.169.254'],
      ['userinfo smuggling the host', 'https://acme.my.salesforce.com@evil.example.com'],
    ])('rejects %s', async (_label, url) => {
      await expect(service.mintToken(url, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/salesforce\.com host/);
      expect(fetchPinnedMock).not.toHaveBeenCalled();
    });

    it.each([
      ['My Domain', 'https://acme.my.salesforce.com'],
      ['sandbox My Domain', 'https://acme--uat.sandbox.my.salesforce.com'],
      ['login', 'https://login.salesforce.com'],
    ])('accepts %s', (_label, url) => {
      expect(SalesforceTokenService.isValidMyDomainUrl(url)).toBe(true);
    });
  });

  describe('error classification', () => {
    it('transport failure is a TransientMintError (retryable 503 upstream)', async () => {
      fetchPinnedMock.mockRejectedValueOnce(new Error('socket hang up'));
      const err = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TransientMintError);
      expect(isTransientMintError(err)).toBe(true);
    });

    it('HTTP 5xx is a TransientMintError', async () => {
      respondWith(503, { error: 'server_error' });
      const err = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TransientMintError);
      expect(isTransientMintError(err)).toBe(true);
    });

    it('HTTP 400 invalid_client is NOT transient — a genuine credential problem', async () => {
      respondWith(400, { error: 'invalid_client', error_description: 'client identifier invalid' });
      const err = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TransientMintError);
      expect(isTransientMintError(err)).toBe(false);
      // XC-secrets-F2: the vendor's own prose stays in the server log.
      expect((err as Error).message).not.toContain('client identifier invalid');
    });

    it('an SSRF policy rejection is NOT transient — retrying cannot fix a disallowed host', async () => {
      fetchPinnedMock.mockRejectedValueOnce(new MockSsrfPolicyError('resolved to a blocked address'));
      const err = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(TransientMintError);
      expect(isTransientMintError(err)).toBe(false);
      expect((err as Error).message).toMatch(/not allowed/);
    });

    it('a 3xx is rejected rather than followed — the form body carries client_secret', async () => {
      fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) => consume(new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })));
      // The consume callback throws; the SUT's catch re-labels it as a transport
      // failure, which is the correct fail-closed outcome.
      await expect(service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/Unable to reach|must not redirect/);
    });
  });

  describe('response-shape validation', () => {
    it('throws when access_token is missing', async () => {
      respondWith(200, { instance_url: INSTANCE_URL });
      await expect(service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/missing access_token/);
    });

    it('throws when instance_url is missing — it is NOT derived from myDomainUrl', async () => {
      respondWith(200, { access_token: ACCESS_TOKEN });
      await expect(service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/missing instance_url/);
    });

    it('rejects an instance_url outside salesforce.com — the vendor response is not trusted to set the runner base URL', async () => {
      respondWith(200, { access_token: ACCESS_TOKEN, instance_url: 'https://evil.example.com' });
      await expect(service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/outside salesforce\.com/);
    });

    it('a non-JSON 200 body is treated as a missing access_token, not a crash', async () => {
      fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) => consume(new Response('<html>maintenance</html>', { status: 200 })));
      await expect(service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET)).rejects.toThrow(/missing access_token/);
    });
  });

  it('never interpolates consumerSecret into any thrown message', async () => {
    respondWith(400, { error: 'invalid_client' });
    const err400 = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
    fetchPinnedMock.mockRejectedValueOnce(new Error('socket hang up'));
    const errNet = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);
    respondWith(200, { access_token: ACCESS_TOKEN });
    const errShape = await service.mintToken(MY_DOMAIN_URL, CONSUMER_KEY, CONSUMER_SECRET).catch((e: unknown) => e);

    for (const e of [err400, errNet, errShape]) {
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).not.toContain(CONSUMER_SECRET);
    }
  });
});
